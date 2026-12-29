'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JwxtClient, StopError, SessionExpiredError, RejectedError, DEFAULT_ENDPOINTS } = require('../lib/http');
const { normalizeTargets, targetLabel, getPair } = require('../lib/params');
const { matchesDetail, sameClass, judgeSubmit } = require('../lib/decision');
const { createGate, run } = require('../lib/runner');
const { savePrivate, readPrivate, acquire } = require('../lib/local');
const { parseStart, resolveMode, parseCli } = require('../grab');

global.fetch = () => { throw new Error('No network in offline tests'); };
const course = { kch:'101', kcmc:'数学', jsxm:'张老师' };
const row = { ...course, jxb_id:'A', jsxx:'002/张老师', do_jxb_id:'example' };
const target = { kch:'101', jxb:'A', teacher:'张老师' };
const normalized = normalizeTargets([target])[0];
const empty = async () => {};
function harness() {
  const h = { writes:0, pending:null, chosen:[], logs:[], rows:[row] };
  h.options = {
    once:true, wait:empty, log:message => h.logs.push(message),
    cfg:{liveAuthorized:true, dryRun:false, targets:[target]},
    journal:{ get:()=>h.pending, set:r=>{ h.pending=r; }, clear:()=>{ h.pending=null; } },
    query:async()=>[course],
    client:{
      tpl:{choosed:{}}, choosed:async()=>[...h.chosen],
      detail:async()=>h.rows, prepareSubmission:(_c,d)=>d,
      submit:async d=>{ h.writes++; h.chosen.push(d); return {json:{flag:1}}; }
    }
  };
  h.run=()=>run(h.options);
  return h;
}
for (const [name, res, expected] of [
  ['negative text',{text:'选课未成功'},'failed'],
  ['credit limit',{json:{msg:'已选学分已达上限',flag:0}},'restricted'],
  ['negative flag wins',{json:{msg:'成功',flag:0}},'failed'],
  ['denied despite flag',{json:{flag:1,msg:'选课失败'}},'failed'],
  ['full class',{json:{msg:'容量已满'}},'full'],
  ['unknown response',{text:'请稍候'},'unknown'],
  ['accepted is provisional',{json:{flag:1}},'accepted']
]) test(name,()=>assert.equal(judgeSubmit(res),expected));

test('teacher mismatch, missing teacher, partial name and wrong class fail',()=>{
  for(const detail of [{jxb_id:'A'}, {jxb_id:'A',jsxm:'李老师'}, {jxb_id:'A',jsxm:'小张老师'}, {...row,jxb_id:'B'}])
    assert.equal(matchesDetail(normalized,course,detail),false);
  assert.ok(matchesDetail(normalized,course,row));
  assert.ok(matchesDetail(normalizeTargets([{teacher:'002'}])[0],course,row));
  assert.equal(sameClass(row,{...row,jxb_id:'B'}),false);
  assert.equal(sameClass(row,{...row,kch:'102'}),false);
  assert.equal(sameClass(row,course),false);
});
test('string target and empty config',()=>{
  assert.match(targetLabel(normalizeTargets('数学')[0]),/数学/);
  assert.equal(normalizeTargets([{}]).length,0);
});
test('mode must be explicit',()=>{
  assert.equal(resolveMode('run',{}),false);
  assert.equal(resolveMode('run',{'--live':true}),true);
  assert.throws(()=>resolveMode('check',{'--live':true}));
  assert.throws(()=>resolveMode('run',{'--live':true,'--dry':true}));
  assert.throws(()=>parseCli(['--liv']));
});
test('timing validates local dates',()=>{
  assert.ok(parseStart('2032-02-29 08:00:00'));
  assert.ok(isNaN(parseStart('2031-02-29 08:00:00')));
});
test('preflight builds request without submitting',async()=>{
  const h=harness();
  h.options.cfg.dryRun=true;
  assert.ok(await h.run());
  assert.equal(h.writes,0);
});
test('missing official roster blocks live',async()=>{
  const h=harness();
  delete h.options.client.tpl.choosed;
  await assert.rejects(h.run(),/已选课表/);
  assert.equal(h.writes,0);
});
test('no duplicate if class already selected',async()=>{
  const h=harness(); h.chosen=[row];
  assert.ok(await h.run()); assert.equal(h.writes,0);
});
test('other section never counts as success',async()=>{
  const h=harness(); h.chosen=[{...row,jxb_id:'B'}];
  await assert.rejects(h.run(),/其他班/);
  assert.equal(h.writes,0);
});
test('multiple candidates require explicit selection',async()=>{
  const h=harness();
  h.options.cfg.targets=[{kch:'101'}];
  h.rows.push({...row,jxb_id:'B'});
  await assert.rejects(h.run(),/多个教学班/);
  assert.equal(h.writes,0);
});
test('success only after exact readback',async()=>{
  const h=harness();
  assert.ok(await h.run()); assert.equal(h.writes,1); assert.equal(h.pending,null);
});
test('false positive remains pending even on restart',async()=>{
  const h=harness();
  h.options.client.submit=async()=>{h.writes++; return {json:{flag:1}};};
  await assert.rejects(h.run(),/未确认/);
  assert.equal(h.pending.jxb_id,'A');
  await assert.rejects(h.run(),/上次提交/);
  assert.equal(h.writes,1);
  h.chosen=[row];
  assert.ok(await h.run()); assert.equal(h.pending,null); assert.equal(h.writes,1);
});
test('write timeout reconciles from roster',async()=>{
  const h=harness();
  h.options.client.submit=async d=>{ h.writes++; h.chosen.push(d); throw new Error('timeout'); };
  assert.ok(await h.run()); assert.equal(h.writes,1);
});
test('write timeout without confirmation blocks further writes',async()=>{
  const h=harness();
  h.options.client.submit=async()=>{h.writes++;throw new Error('timeout');};
  await assert.rejects(h.run(),/未确认/);
  assert.ok(h.pending); assert.equal(h.writes,1);
});
test('permission denial stops without retry',async()=>{
  const h=harness(); h.options.once=false;
  h.options.client.submit=async()=>{ h.writes++; return {json:{msg:'无权限'}}; };
  await assert.rejects(h.run(),/限制/); assert.equal(h.writes,1);
});
test('a failed disk write prevents submission',async()=>{
  const h=harness();
  h.options.journal.set=()=>{throw new Error('disk');};
  await assert.rejects(h.run(),/disk/); assert.equal(h.writes,0);
});
test('a second login requested only once before a write',async()=>{
  const h=harness(); let n=0;
  h.options.client.choosed=async()=>{throw new SessionExpiredError();};
  h.options.renew=async()=>{ n++; return h.options.client; };
  await assert.rejects(h.run(),SessionExpiredError);
  assert.equal(n,1); assert.equal(h.writes,0);
});
test('group uses priority and only one successful course',async()=>{
  const h=harness();
  const second={kch:'102',jxb_id:'B',kcmc:'物理'};
  h.options.cfg.targets=[{kch:'102',group:'G'},{...target,group:'G',priority:2}];
  h.options.query=async()=>[second,course];
  h.options.client.detail=async c=>c===second?[second]:[row];
  assert.ok(await h.run()); assert.deepEqual(h.chosen,[row]); assert.equal(h.writes,1);
});
test('request budget shared by concurrent clients',async()=>{
  const gate=createGate(0,2,empty);
  const outcomes=await Promise.allSettled([gate(Infinity),gate(Infinity),gate(Infinity)]);
  assert.deepEqual(outcomes.map(r=>r.status),['fulfilled','fulfilled','rejected']);
  await assert.rejects(createGate(1,2)(0), StopError);
});
test('wrong origin and wrong action are blocked',()=>{
  assert.throws(()=>new JwxtClient({origin:'https://example.org'}),StopError);
  const client=new JwxtClient({ endpoints:{query:DEFAULT_ENDPOINTS.submit} });
  assert.throws(()=>client.resolve('query'),StopError);
  assert.throws(()=>client.cookieHeader('http://jwxt.nbt.edu.cn/'),StopError);
});
test('unrecognized and paged rosters cannot be accepted as empty',async()=>{
  const client=new JwxtClient({},{choosed:{pairs:[]}});
  for(const json of [false,0,{}, {rows:[],total:2},{rows:[{}]}, {flag:0,rows:[]}]){
    client.post=async()=>({json});
    await assert.rejects(client.choosed());
  }
  client.post=async()=>({json:[]});
  assert.deepEqual(await client.choosed(),[]);
});
test('exact detail id and no fallback on write failure',async()=>{
  const cfg={dryRun:true};
  const client=new JwxtClient(cfg,{query:{pairs:[['sample','test']]}});
  let n=0;
  client.post=async()=>{n++;throw new Error('timeout');};
  const request=client.prepareSubmission({...course,jxb_id:'B'},{jxb_id:'A'});
  assert.equal(getPair(request.pairs,'jxb_ids'),'A');
  await assert.rejects(client.submit(request),StopError);
  assert.equal(n,0);
  cfg.liveAuthorized=true; cfg.dryRun=false;
  await assert.rejects(client.submit(request),/timeout/);
  assert.equal(n,1);
});
test('rate limit stops immediately',async()=>{
  const h=harness(); let reads=0;
  h.options.once=false;
  h.options.query=async()=>{reads++;throw new RejectedError();};
  await assert.rejects(h.run(),RejectedError); assert.equal(reads,1);
});
test('Windows encrypted session roundtrip; exclusive lock', {skip:process.platform!=='win32'},()=>{
  const dir=fs.mkdtempSync(path.join(__dirname,'jwxt-offline-'));
  const file=path.join(dir,'test.dpapi');
  const lock=path.join(dir,'test.lock');
  const data={cookie:'mock-secret-测试-0001'};
  try {
    const release=acquire(lock);
    assert.throws(()=>acquire(lock),/运行锁/);
    release();
    savePrivate(file,data);
    assert.equal(fs.readFileSync(file).includes(Buffer.from(data.cookie)),false);
    assert.deepEqual(readPrivate(file),data);
  } finally {
    fs.rmSync(file,{force:true});fs.rmSync(lock,{force:true});fs.rmdirSync(dir);
  }
});

test('HTTP flow is fully mocked and verifies the exact section', async t=>{
  const cfg={liveAuthorized:true,dryRun:false,targets:[target]};
  const tpl={query:{pairs:[['xkxnm','2030']]},choosed:{pairs:[]}};
  const client=new JwxtClient(cfg,tpl,{cookies:[{domain:'jwxt.nbt.edu.cn',name:'demo',value:'offline'}]});
  const h=harness();
  let writes=0, reads=0;
  t.mock.method(global,'fetch', async(url,opts)=>{
    const route=new URL(url).pathname;
    assert.equal(opts.headers.Cookie,'demo=offline');
    assert.equal(opts.redirect,'manual');
    const data=new URLSearchParams(opts.body);
    let value;
    if (route===DEFAULT_ENDPOINTS.choosed) { reads++; value=writes?[row]:[]; }
    else if (route===DEFAULT_ENDPOINTS.query) value={rows:[course],total:1};
    else if (route===DEFAULT_ENDPOINTS.detail) value=[row];
    else if (route===DEFAULT_ENDPOINTS.submit) {
      assert.equal(data.get('jxb_ids'),row.do_jxb_id);
      writes++; value={flag:1};
    } else throw new Error('unexpected endpoint');
    return new Response(JSON.stringify(value));
  });
  h.options.client=client;
  h.options.query=async c=>(await c.queryAll('')).list;
  assert.ok(await h.run());
  assert.equal(writes,1);
  assert.equal(reads,3);
  assert.equal(h.pending,null);
});
test('rejected HTTP is never retried on another endpoint',async t=>{
  const client=new JwxtClient({},{choosed:{pairs:[]}},{cookies:[{domain:'jwxt.nbt.edu.cn',name:'demo',value:'offline'}]});
  for (const [status,kind] of [[401,SessionExpiredError],[403,RejectedError],[429,RejectedError]]) {
    const mock=t.mock.method(global,'fetch',async()=>new Response('',{status}));
    await assert.rejects(client.choosed(),kind);
    assert.equal(mock.mock.callCount(),1);
    mock.mock.restore();
  }
});
test('shared batch slots include spacing',async t=>{
  let now=10000;
  t.mock.method(Date,'now',()=>now);
  const waits=[];
  const gate=createGate(1500,10,async ms=>{waits.push(ms);now+=ms;});
  await Promise.all([gate(Infinity),gate(Infinity),gate(Infinity)]);
  assert.equal(waits.length,2);
  assert.deepEqual(waits,[1500,1500]);
});
test('blocked readback after write retains journal',async()=>{
  const h=harness();
  h.options.client.choosed=async()=>{if(h.writes) throw new SessionExpiredError();return [];};
  await assert.rejects(h.run(),/无法核对/);
  assert.equal(h.writes,1);
  assert.ok(h.pending);
});
test('overlapping targets cannot submit twice on a full class',async()=>{
  const h=harness();
  h.options.cfg.targets=[target,{kch:'101'}];
  h.options.client.submit=async()=>{h.writes++;return {json:{msg:'人数已满'}};};
  assert.equal(await h.run(),false);
  assert.equal(h.writes,1);
});
test('safe recovery after an expired read session',async()=>{
  const h=harness(), original=h.options.client;
  h.options.client={...original,choosed:async()=>{throw new SessionExpiredError();}};
  h.options.renew=async()=>original;
  assert.ok(await h.run());
  assert.equal(h.writes,1);
});
test('incomplete list cannot decide a unique target',async()=>{
  const client=new JwxtClient({maxPages:1,pageSize:1});
  client.query=async()=>({list:[row],raw:{total:2}});
  await assert.rejects(client.queryAll(''),/分页/);
});
test('retry budget is bounded on network errors',async()=>{
  const h=harness(); let reads=0;
  h.options.once=false;
  h.options.query=async()=>{reads++;throw new Error('network');};
  await assert.rejects(h.run(),/network/);
  assert.equal(reads,3);
  assert.equal(h.writes,0);
});

test('dangerous message with empty list still blocks live',async()=>{
  const client=new JwxtClient({},{choosed:{pairs:[]}});
  client.post=async()=>({json:{msg:'没有权限',rows:[]}});
  await assert.rejects(client.choosed(),RejectedError);
});
test('group member with uncertain section blocks other choices',async()=>{
  const h=harness();
  h.chosen=[{kch:'102'}];
  h.options.cfg.targets=[{...target,group:'same'},{kch:'102',group:'same'}];
  await assert.rejects(h.run(),/同组/);
  assert.equal(h.writes,0);
});
test('mocked login capture stores only encrypted state, with TLS checks enabled',{skip:process.platform!=='win32'},async()=>{
  const { captureSession }=require('../lib/capture');
  const { EventEmitter }=require('node:events');
  const { DEFAULT_ORIGIN }=require('../lib/http');
  const dir=fs.mkdtempSync(path.join(__dirname,'jwxt-capture-'));
  const ctx=new EventEmitter();
  let closed=false;
  const browserType={launch:async()=>({
    newContext:async opts=>{assert.ok(!opts.ignoreHTTPSErrors);return ctx;},
    close:async()=>{closed=true;}
  })};
  const page={
    goto:async()=>{
      for(const kind of ['query','choosed'])ctx.emit('request',{
        method:()=> 'POST',url:()=> DEFAULT_ORIGIN+DEFAULT_ENDPOINTS[kind],
        postData:()=>kind==='query'?'demo=offline':null,headers:()=>({})
      });
    },
    waitForTimeout:empty,
    url:()=> DEFAULT_ORIGIN+'/jwglxt/xsxk/Index.html',
    frames:()=>[{url:()=>page.url(), evaluate:async fn=>String(fn).includes('querySelectorAll')?{kklxdm:'10'}:''}],
    evaluate:async()=> 'test-agent'
  };
  ctx.pages=()=>[page];
  ctx.newPage=async()=>page;
  ctx.cookies=async url=>{
    assert.equal(url, DEFAULT_ORIGIN+'/jwglxt/xsxk/');
    return [{domain:'jwxt.nbt.edu.cn',name:'demo',value:'offline'}];
  };
  try {
    const session=await captureSession({browserPath:process.execPath,profileDir:dir},()=>{},browserType);
    assert.ok(session.tpl.choosed);
    assert.deepEqual(fs.readdirSync(dir).sort(),['.tmp','session.dpapi']);
    assert.deepEqual(readPrivate(path.join(dir,'session.dpapi')),session);
    assert.ok(closed);
  } finally {
    fs.rmSync(path.join(dir,'session.dpapi'),{force:true});
    fs.rmdirSync(path.join(dir,'.tmp'));
    fs.rmdirSync(dir);
  }
});

const { seats } = require('../lib/seats');

function watchHarness(samples, extra={}) {
  const h=harness();
  Object.assign(h.options.cfg,{watch:true,notify:false,maxRunMs:1000,...extra});
  h.options.once=false;
  h.index=0;
  h.options.client.detail=async()=>{
    if (h.index>=samples.length) throw new StopError('end-of-samples');
    return [{...row,...samples[h.index++]}];
  };
  h.waits=[];
  h.options.wait=async ms=>{
    h.waits.push(ms);
    if (h.waits.length>20) throw new StopError('too many waits');
  };
  return h;
}
const fullSeat={jxbrl:'120',yxzrs:'120'};
const returned={jxbrl:'120',yxzrs:'119'};
const expanded={jxbrl:'130',yxzrs:'120'};

test('capacity alone is not evidence of availability',()=>{
  assert.equal(seats(fullSeat).available,0);
  assert.equal(seats(returned).available,1);
  assert.equal(seats(expanded).available,10);
  assert.equal(seats({jxbrl:120}).available,null);
  assert.equal(seats({jxbrl:120,yxzrs:' '}).available,null);
  assert.equal(seats({jxbrl:'120',yxzrs:-1}).available,null);
  assert.equal(seats({...expanded,syrs:0}).available,0);
  assert.equal(seats({syrs:'2'}).available,2);
});
test('watch writes on the first returned seat and confirms afterwards',async t=>{
  t.mock.method(Date,'now',()=>5000);
  const h=watchHarness([fullSeat,fullSeat,returned,returned]);
  assert.ok(await h.run());
  assert.equal(h.writes,1);
  assert.equal(h.index,3);
  assert.deepEqual(h.waits,[1000,1000]);
  assert.equal(h.options.client.deadline,Infinity);
  assert.ok(h.logs.some(line=>line.includes('回流')));
});
test('capacity expansion makes a seat available',async()=>{
  const h=watchHarness([fullSeat,expanded,expanded]);
  assert.ok(await h.run());
  assert.equal(h.writes,1);
  assert.ok(h.logs.some(line=>line.includes('扩容')));
});
test('capacity growth with no available seat cannot submit',async()=>{
  const h=watchHarness([fullSeat,{jxbrl:130,yxzrs:130},{jxbrl:132,yxzrs:134}]);
  await assert.rejects(h.run(),/end-of-samples/);
  assert.equal(h.writes,0);
});
test('default watch ignores preexisting seats, including unchanged positive counts',async()=>{
  const h=watchHarness([returned,returned,returned]);
  await assert.rejects(h.run(),/end-of-samples/);
  assert.equal(h.writes,0);
});
test('optional initial offer uses the first positive detail without another call',async()=>{
  const h=watchHarness([{...returned,do_jxb_id:'fresh'}],{includeOpen:true});
  assert.ok(await h.run());
  assert.equal(h.chosen[0].do_jxb_id,'fresh');
  assert.equal(h.writes,1);
});
test('missing count never triggers a blind write',async()=>{
  const h=watchHarness([{jxbrl:'120'},{jxbrl:'130'}],{includeOpen:true});
  await assert.rejects(h.run(),/end-of-samples/);
  assert.equal(h.writes,0);
});
test('server full after a return waits until another observed opening',async t=>{
  let now=10000;
  t.mock.method(Date,'now',()=>now);
  const h=watchHarness([fullSeat,returned,fullSeat,returned]);
  h.options.wait=async ms=>{now+=ms;};
  h.options.client.submit=async d=>{
    if (++h.writes===1) return {json:{msg:'人数已满'}};
    h.chosen.push(d); return {json:{flag:1}};
  };
  assert.ok(await h.run());
  assert.equal(h.index,4); assert.equal(h.writes,2);
});
test('a newly listed matching class is eligible after a missing round',async()=>{
  const h=watchHarness([returned,returned]);
  let rounds=0;
  h.options.query=async()=>++rounds===1?[]:[course];
  assert.ok(await h.run());
  assert.equal(rounds,2); assert.equal(h.writes,1);
});
test('official closed status forbids a positive-seat write',async()=>{
  for(const restricted of [{msg:'禁选'},{sfkx:'0'},{xkztmc:'选课未开始'}]) {
    const h=watchHarness([{...returned,...restricted}],{includeOpen:true});
    await assert.rejects(h.run(),/禁选/);
    assert.equal(h.writes,0);
  }
});
test('a conflicting teacher on the returning seat prevents submission',async()=>{
  const h=watchHarness([fullSeat,{...returned,jsxx:'001/李老师',jsxm:'李老师'}]);
  await assert.rejects(h.run(),/end-of-samples/);
  assert.equal(h.writes,0);
});
test('read only watch reports a return without preparing or sending',async()=>{
  const h=watchHarness([fullSeat,returned],{dryRun:true,liveAuthorized:false});
  h.options.client.prepareSubmission=()=>assert.fail('unexpected prepare');
  await assert.rejects(h.run(),/end-of-samples/);
  assert.ok(h.logs.some(line=>line.includes('出现回流')));
  assert.equal(h.writes,0);
});
test('watch does not resend an unconfirmed write',async()=>{
  const h=watchHarness([fullSeat,returned,returned,returned]);
  h.options.client.submit=async()=>{ h.writes++; return {json:{flag:1}}; };
  await assert.rejects(h.run(),/未确认/);
  assert.equal(h.writes,1);assert.ok(h.pending);
});
test('rolling budget waits instead of terminating',async t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const gate=createGate(1000,2,async ms=>{ now+=ms; },900000);
  const starts=[];
  for(let i=0;i<5;i++) {await gate(Infinity);starts.push(now);}
  assert.deepEqual(starts,[1000,2000,901000,902000,1801000]);
});
test('same detail form is requested once each round for six sections',async()=>{
  const client=new JwxtClient({},{query:{pairs:[['sample','1']]}});
  let reads=0;
  client.post=async()=>{reads++;return {json:[row]};};
  for (let round=0;round<2;round++) {
    const cache=new Map();
    for(let i=0;i<6;i++) await client.detail({...course,jxb_id:String(i)},cache);
  }
  assert.equal(reads,2);
});
test('watch flags require intentional selection',()=>{
  assert.equal(resolveMode('run',parseCli(['--watch']).flags),false);
  assert.throws(()=>resolveMode('run',{'--watch':true,'--once':true}));
  assert.throws(()=>resolveMode('run',{'--include-open':true}));
  assert.throws(()=>resolveMode('check',{'--watch':true}));
});

test('temporary outages back off and recover without a spurious write',async()=>{
  const {TransientReadError}=require('../lib/http');
  const h=watchHarness([fullSeat,returned,returned]);
  let requests=0;
  h.options.query=async()=>{
    if (++requests<=4) throw new TransientReadError();
    return [course];
  };
  assert.ok(await h.run());
  assert.equal(h.writes,1);
  assert.deepEqual(h.waits.slice(0,4),[60000,120000,240000,300000]);
});
test('watch never retries a rate limit',async()=>{
  const h=watchHarness([]);
  h.options.query=async()=>{throw new RejectedError('429');};
  await assert.rejects(h.run(),RejectedError);
  assert.equal(h.waits.length,0);
});
test('after a write, the verified roster protects later targets in this round',async()=>{
  const h=watchHarness([expanded,expanded],{includeOpen:true, targets:[target,{kch:'202',jxb:'B'}]});
  const second={kch:'202',jxb_id:'B',...returned};
  h.options.query=async()=>[course,second];
  h.options.client.detail=async c=>c===second?[second]:[{...row,...returned}];
  h.options.client.submit=async d=>{h.writes++;h.chosen.push(d,second);return {json:{flag:1}};};
  assert.ok(await h.run()); assert.equal(h.writes,1);
});
test('same stale seat count after a full response is not resubmitted',async t=>{
  let now=5000;
  t.mock.method(Date,'now',()=>now);
  const h=watchHarness([fullSeat,returned,returned,returned,returned]);
  h.options.wait=async ms=>{now+=ms;};
  h.options.client.submit=async()=>{h.writes++;return {json:{msg:'人数已满'}};};
  await assert.rejects(h.run(),/end-of-samples/);
  assert.equal(h.writes,1);
  assert.equal(h.pending,null);
});

test('watch starts a write on detection, then verifies against the roster',async t=>{
  const {batchGate}=require('../grab');
  const config=require('../config.example.json');
  const h=watchHarness([fullSeat,fullSeat,fullSeat,returned,returned],config);
  Object.assign(h.options.cfg,{targets:[target],dryRun:false,liveAuthorized:true,watch:true,notify:false});
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const sleep=async ms=>{now+=ms;};
  const slot=batchGate(config,true,sleep);
  h.options.wait=sleep;
  const events=[];
  for (const [obj,key] of [[h.options,'query'],[h.options.client,'choosed'],[h.options.client,'detail'],[h.options.client,'submit']]) {
    const call=obj[key];
    obj[key]=async (...args)=>{
      await slot(Infinity,key==='submit');
      events.push([key,now-100000]);
      now+=120;
      return call(...args);
    };
  }
  assert.ok(await h.run());
  assert.deepEqual(events,[
    ['choosed',0],['query',1000],['detail',2000],['detail',3000],['detail',4000],['detail',5000],
    ['submit',5120],['choosed',7000]
  ]);
  assert.equal(h.writes,1);
});
test('one second shared gate continues across the 15 minute rolling window',async t=>{
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const gate=require('../grab').batchGate(require('../config.example.json'),true,async ms=>{now+=ms;});
  for(let i=0;i<1000;i++) {
    await gate(Infinity);
    assert.equal(now,100000+i*1000);
  }
});
test('each account gets an independent gate and polls concurrently',async t=>{
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const config=require('../config.example.json');
  const {batchGate}=require('../grab');
  const wait=async ms=>{now+=ms;};
  const a=batchGate({...config,watchRequestGapMs:1000},true,wait);
  const b=batchGate({...config,watchRequestGapMs:2000},true,wait);
  await Promise.all([a(Infinity),b(Infinity)]);
  assert.equal(now,100000);
  await Promise.all([a(Infinity),b(Infinity)]);
  assert.equal(now,102000);
});
test('read-only watch refreshes catalog and roster after a minute',async t=>{
  let now=100000, catalogReads=0, rosterReads=0;
  t.mock.method(Date,'now',()=>now);
  const h=watchHarness(Array(65).fill(fullSeat),{dryRun:true,liveAuthorized:false});
  h.options.wait=async ms=>{now+=ms;};
  h.options.query=async()=>{catalogReads++;return [course];};
  h.options.client.choosed=async()=>{rosterReads++;return [];};
  await assert.rejects(h.run(),/end-of-samples/);
  assert.equal(catalogReads,2);
  assert.equal(rosterReads,2);
  assert.equal(h.writes,0);
});

test('a watch write still respects a saturated rolling budget',async t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const gate=createGate(1000,2,async ms=>{now+=ms;},10000);
  await gate(Infinity); await gate(Infinity);
  await gate(Infinity,true);
  assert.equal(now,11000);
});
test('HTTP client prioritizes only the authorized watch submission',async t=>{
  const calls=[];
  t.mock.method(global,'fetch',async()=>new Response('[]'));
  const cfg={liveAuthorized:true,dryRun:false,watch:true,gate:async(_,write)=>calls.push(write)};
  const client=new JwxtClient(cfg,{choosed:{pairs:[]}},{cookies:[{domain:'jwxt.nbt.edu.cn',name:'demo',value:'offline'}]});
  const request={endpoint:client.resolve('submit'),pairs:[]};
  await client.submit(request);
  await client.choosed();
  cfg.watch=false;
  await client.submit(request);
  assert.deepEqual(calls,[true,false,false]);
});

test('normal live runs continuously, preserving explicit watch and once',()=>{
  const {runFlags}=require('../grab');
  for (const args of [['--live'],['--all','--live'],['--account','me','--live']]) {
    const flags=runFlags('run',parseCli(args).flags);
    assert.ok(flags['--watch'] && flags['--include-open']);
  }
  assert.ok(!runFlags('run',{'--watch':true,'--live':true})['--include-open']);
  assert.ok(!runFlags('run',{'--once':true,'--live':true})['--watch']);
  assert.ok(!runFlags('check',{})['--watch']);
  assert.throws(()=>runFlags('check',{'--live':true}));
});
test('continuous live waits through six simulated hours and two separate session renewals',async t=>{
  const {runFlags}=require('../grab');
  const flags=runFlags('run',{'--live':true});
  const h=watchHarness([],{watch:flags['--watch'],includeOpen:flags['--include-open'],maxRunMs:900000});
  let now=100000, reads=0, renewals=0;
  t.mock.method(Date,'now',()=>now);
  h.options.wait=async ms=>{now+=ms;};
  h.options.client.detail=async()=>{
    reads++;
    if(reads===3001 || reads===12001) throw new SessionExpiredError();
    if(reads>21603) throw new StopError('unexpected extra round');
    return [{...row,...(reads===21603?returned:fullSeat)}];
  };
  h.options.renew=async()=>{renewals++;return h.options.client;};
  assert.ok(await h.run());
  assert.equal(now-100000,21600000);
  assert.equal(renewals,2);
  assert.equal(h.writes,1);
  assert.equal(h.pending,null);
});
test('watch backs off and resumes after a read rate limit',async()=>{
  const {RateLimitError}=require('../lib/http');
  const h=watchHarness([fullSeat,returned]);
  let requests=0;
  const realQuery=h.options.query;
  h.options.query=async()=>{ if(++requests<=2) throw new RateLimitError('操作频繁'); return realQuery(); };
  assert.ok(await h.run());
  assert.equal(h.writes,1);
  assert.deepEqual(h.waits.slice(0,2),[300000,600000]);
});
test('watch backs off and resumes after a temporary HTML page',async()=>{
  const {UpstreamHtmlError}=require('../lib/http');
  const h=watchHarness([fullSeat,returned]);
  let requests=0;
  const realQuery=h.options.query;
  h.options.query=async()=>{ if(++requests===1) throw new UpstreamHtmlError('维护'); return realQuery(); };
  assert.ok(await h.run());
  assert.equal(h.writes,1);
  assert.equal(h.waits[0],60000);
});
test('HTTP 429 becomes a retryable rate limit and honors Retry-After',async t=>{
  const {RateLimitError}=require('../lib/http');
  const client=new JwxtClient({},{choosed:{pairs:[]}},{cookies:[{domain:'jwxt.nbt.edu.cn',name:'demo',value:'offline'}]});
  const mock=t.mock.method(global,'fetch',async()=>new Response('',{status:429,headers:{'Retry-After':'120'}}));
  await assert.rejects(client.choosed(),e=>e instanceof RateLimitError && e.retryAfterMs===120000);
  assert.equal(mock.mock.callCount(),1);
});
test('read rate limit message is recoverable while a generic refusal is not',async()=>{
  const {RateLimitError}=require('../lib/http');
  const client=new JwxtClient({},{choosed:{pairs:[]}});
  client.post=async()=>({json:{msg:'操作过于频繁，请稍后再试',rows:[]}});
  await assert.rejects(client.choosed(),RateLimitError);
  client.post=async()=>({json:{msg:'无权限',rows:[]}});
  await assert.rejects(client.choosed(),e=>!(e instanceof RateLimitError));
});
test('rate limit during a write still stops and keeps the journal',async()=>{
  const {RateLimitError}=require('../lib/http');
  const h=watchHarness([returned],{includeOpen:true});
  h.options.client.submit=async()=>{h.writes++;throw new RateLimitError('HTTP 429');};
  await assert.rejects(h.run(),/中止|核实/);
  assert.equal(h.writes,1);
  assert.ok(h.pending);
});
