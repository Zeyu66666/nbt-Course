'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { createConfigApi } = require('../lib/config');
const { createUiServer, sanitizeTargetInput } = require('../lib/server');
const { run, createGate, UserStoppedError, ScheduledEndError } = require('../lib/runner');
const { savePrivate, files } = require('../lib/local');
const { RateLimitError, NoClassError, SessionExpiredError, RejectedError, JwxtClient, DEFAULT_ORIGIN, DEFAULT_ENDPOINTS } = require('../lib/http');
const { getPair } = require('../lib/params');
const { captureSession } = require('../lib/capture');
const { query: grabQuery } = require('../grab');
const { EventEmitter } = require('node:events');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(__dirname, prefix));
}

function rawRequest(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('runner graceful stop interrupts backoff immediately without waiting', async () => {
  const controller = new AbortController();
  const events = [];
  const cfg = {
    liveAuthorized: false,
    dryRun: true,
    watch: true,
    notify: false,
    watchIntervalMs: 1000,
    watchRateLimitBackoffMs: 300000,
    targets: [{ kch: '101', jxb: 'A' }]
  };
  let calls = 0;
  const startedAt = Date.now();
  await assert.rejects(
    run({
      cfg,
      signal: controller.signal,
      onEvent: evt => {
        events.push(evt);
        if (evt.type === 'backoff' && evt.delayMs > 0) {
          setTimeout(() => controller.abort(), 30);
        }
      },
      query: async () => {
        calls++;
        throw new RateLimitError('操作频繁');
      },
      journal: { get: () => null, set: () => {}, clear: () => {} },
      log: () => {},
      once: false,
      client: { tpl: { choosed: { pairs: [] } }, choosed: async () => [] }
    }),
    UserStoppedError
  );
  assert.equal(calls, 1);
  assert.ok(Date.now() - startedAt < 2000, 'backoff sleep should abort immediately');
  assert.ok(events.some(e => e.type === 'backoff' && e.reason === 'rate_limit'));
});

test('runner never aborts an in-flight commit verification when stopped mid-write', async () => {
  const controller = new AbortController();
  const course = { kch: '101', kcmc: '数学' };
  const row = { kch: '101', kcmc: '数学', jxb_id: 'A', do_jxb_id: 'encA', jxbrl: '50', yxzrs: '49' };
  let writes = 0;
  let pending = null;
  let chosen = [];
  const events = [];

  const ok = await run({
    cfg: { liveAuthorized: true, dryRun: false, watch: true, includeOpen: true, notify: false, targets: [{ kch: '101', jxb: 'A' }] },
    signal: controller.signal,
    onEvent: evt => events.push(evt),
    wait: async () => {},
    query: async () => [course],
    journal: { get: () => pending, set: r => { pending = r; }, clear: () => { pending = null; } },
    log: () => {},
    once: false,
    client: {
      tpl: { choosed: { pairs: [] } },
      choosed: async () => [...chosen],
      detail: async () => [row],
      prepareSubmission: (_c, d) => d,
      submit: async d => {
        writes++;
        // User hits Stop during the write: readback must still complete cleanly!
        controller.abort();
        chosen.push(d);
        return { json: { flag: 1 } };
      }
    }
  });
  assert.equal(ok, true);
  assert.equal(writes, 1);
  assert.equal(pending, null);
  assert.ok(events.some(e => e.type === 'target' && e.status === 'confirmed'));
});

test('createGate reports slot usage via onSlot callback and supports signal abort', async () => {
  const slots = [];
  const gate = createGate(5000, 10, undefined, 900000, s => slots.push(s));
  await gate(Infinity);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].used, 1);
  assert.equal(slots[0].limit, 10);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const t0 = Date.now();
  await assert.rejects(gate(Infinity, false, controller.signal), UserStoppedError);
  assert.ok(Date.now() - t0 < 2000);
});

test('sanitizeTargetInput enforces required fields and mutex group constraints', () => {
  assert.throws(() => sanitizeTargetInput({}), /至少填写/);
  assert.throws(() => sanitizeTargetInput({ kw: '数学', group: 'G1' }), /互斥组/);
  assert.deepEqual(sanitizeTargetInput({ kch: ' 101 ', kw: ' 数学 ', priority: '2', group: 'G1' }), {
    kch: '101',
    kw: '数学',
    group: 'G1',
    priority: 2
  });
});

test('UI server enforces Host, Origin, Token auth and never leaks session secrets', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-ui-sec-');
  const cfgApi = createConfigApi(dir);
  const secretCookieVal = 'super-secret-cookie-value-9999';
  const secretCsrf = 'csrf-secret-token-8888';

  const ui = createUiServer({
    configApi: cfgApi,
    token: 'test-token-abc'
  });
  const srv = await ui.start();
  try {
    // 1. Unauthorized / rejected without token
    const rNoTok = await rawRequest(srv.port, 'GET', '/');
    assert.equal(rNoTok.status, 403);

    // 2. Authorized / returns HTML with token injected and HttpOnly SameSite=Strict cookie
    const rHome = await rawRequest(srv.port, 'GET', '/?token=test-token-abc');
    assert.equal(rHome.status, 200);
    assert.match(rHome.text, /<title>nbt-Course<\/title>/);
    assert.ok(rHome.text.includes('window.__JWXT_TOKEN__ = "test-token-abc";'));
    assert.ok((rHome.headers['set-cookie'] || []).some(c => c.includes('HttpOnly') && c.includes('SameSite=Strict')));

    // 3. API without X-JWXT-Token rejected
    const rApiNoTok = await rawRequest(srv.port, 'GET', '/api/state');
    assert.equal(rApiNoTok.status, 403);

    // 4. Foreign Host rejected (DNS rebinding defense)
    const rBadHost = await rawRequest(srv.port, 'GET', '/api/state', {
      Host: 'evil.example.com:' + srv.port,
      'X-JWXT-Token': 'test-token-abc'
    });
    assert.equal(rBadHost.status, 403);

    // 5. Foreign Origin on POST rejected (CSRF defense)
    const rBadOrigin = await rawRequest(srv.port, 'POST', '/api/accounts', {
      'X-JWXT-Token': 'test-token-abc',
      Origin: 'https://evil.example.com',
      'Content-Type': 'application/json'
    }, { name: 'evil' });
    assert.equal(rBadOrigin.status, 403);

    // 6. Save encrypted DPAPI session with secrets, verify /api/state NEVER exposes them
    const meDir = path.join(dir, 'accounts', 'me');
    fs.mkdirSync(meDir, { recursive: true });
    savePrivate(files(meDir).session, {
      tpl: {
        meta: { capturedAt: '2026-12-29T12:00:00.000Z', csrf: secretCsrf },
        query: { pairs: [['kklxdm', '10']] },
        choosed: { pairs: [] }
      },
      state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'JSESSIONID', value: secretCookieVal }] }
    });

    const rState = await rawRequest(srv.port, 'GET', '/api/state', { 'X-JWXT-Token': 'test-token-abc' });
    assert.equal(rState.status, 200);
    assert.equal(rState.text.includes(secretCookieVal), false);
    assert.equal(rState.text.includes(secretCsrf), false);
    assert.equal(rState.json.origin, DEFAULT_ORIGIN);
    assert.equal(rState.json.accounts[0].name, 'me');
    assert.equal(rState.json.accounts[0].loggedIn, true);
    assert.equal(rState.json.accounts[0].hasChoosed, true);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI server end-to-end API flow: accounts, targets, courses, settings, check, live & pending', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-ui-flow-');
  const cfgApi = createConfigApi(dir);
  const sampleCourse = { kch: '10010001', kch_id: '10010001', kcmc: '高等数学', jxb_id: 'JXB001', jxbmc: '10010001-01', jsxx: '001/张老师', sksj: '周一1-2节', xf: '4' };
  const sampleCourseSec2 = { kch: '10010001', kch_id: '10010001', kcmc: '高等数学', jxb_id: 'JXB002', jxbmc: '10010001-02', jsxx: '002/李老师', sksj: '周二1-2节', xf: '4' };
  const sampleDetail = { ...sampleCourse, jxb_id: 'JXB001', do_jxb_id: 'DO001', jxbrl: '60', yxzrs: '58' };
  let writes = 0;
  let chosen = [];

  const ui = createUiServer({
    configApi: cfgApi,
    token: 'tok-flow',
    queryFn: async () => [sampleCourse, sampleCourseSec2],
    createClientFn: () => ({
      tpl: { query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
      choosed: async () => [...chosen],
      detail: async () => [sampleDetail],
      prepareSubmission: (_c, d) => d,
      submit: async d => { writes++; chosen.push(d); return { json: { flag: 1 } }; }
    })
  });
  const srv = await ui.start();
  const auth = { 'X-JWXT-Token': 'tok-flow', 'Content-Type': 'application/json' };

  try {
    // Seed session for default account "me"
    const meDir = path.join(dir, 'accounts', 'me');
    fs.mkdirSync(meDir, { recursive: true });
    savePrivate(files(meDir).session, {
      tpl: { meta: { capturedAt: '2026-12-29T12:00:00.000Z' }, query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
      state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'mock' }] }
    });

    // Create second account & verify case-insensitive duplicate blocked
    const rAcc = await rawRequest(srv.port, 'POST', '/api/accounts', auth, { name: 'friend1' });
    assert.equal(rAcc.status, 201);
    const rDup = await rawRequest(srv.port, 'POST', '/api/accounts', auth, { name: 'FRIEND1' });
    assert.equal(rDup.status, 409);

    // Fetch courses (grouped by course) + section detail
    const rCourses = await rawRequest(srv.port, 'GET', '/api/accounts/me/courses?refresh=1', auth);
    assert.equal(rCourses.status, 200);
    assert.equal(rCourses.json.count, 1);
    assert.equal(rCourses.json.totalRows, 2);
    assert.equal(rCourses.json.courses[0].sectionCount, 2);
    const courseKey = rCourses.json.courses[0].key;

    const rDetail = await rawRequest(srv.port, 'POST', '/api/accounts/me/course-detail', auth, { courseKey });
    assert.equal(rDetail.status, 200);
    assert.equal(rDetail.json.sections.length, 1);
    assert.equal(rDetail.json.sections[0].seats.available, 2);

    // Add target from picked section
    const rAdd = await rawRequest(srv.port, 'POST', '/api/accounts/me/targets', auth, {
      kch: '10010001', kw: '高等数学', jxb: 'JXB001', teacher: '张老师'
    });
    assert.equal(rAdd.status, 201);
    assert.equal(rAdd.json.targets.length, 1);

    // Settings validation: reject past startAt and out-of-range interval
    const rBadSet = await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { startAt: '2020-01-01 09:00:00' });
    assert.equal(rBadSet.status, 400);
    const rGoodSet = await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { watchIntervalMs: 1500, startAt: '' });
    assert.equal(rGoodSet.status, 200);

    // Live start MUST fail without explicit confirmLive: true
    const rNoConfirm = await rawRequest(srv.port, 'POST', '/api/accounts/me/start', auth, {});
    assert.equal(rNoConfirm.status, 400);
    assert.equal(writes, 0);

    // Read-only check must NOT write
    const rCheck = await rawRequest(srv.port, 'POST', '/api/accounts/me/check', auth, {});
    assert.equal(rCheck.status, 202);
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 50));
      const st = await rawRequest(srv.port, 'GET', '/api/state', auth);
      if (st.json.tasks.me.status === 'done') break;
    }
    assert.equal(writes, 0);

    // Confirmed live start writes once and confirms via official roster
    const rLive = await rawRequest(srv.port, 'POST', '/api/accounts/me/start', auth, { confirmLive: true });
    assert.equal(rLive.status, 202);
    let finalTask = null;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 50));
      const st = await rawRequest(srv.port, 'GET', '/api/state', auth);
      finalTask = st.json.tasks.me;
      if (finalTask.status === 'done') break;
    }
    assert.equal(finalTask.status, 'done');
    assert.equal(writes, 1);
    assert.equal(finalTask.targetStates['1'].status, 'confirmed');

    // Pending clear requires exact CLEAR string
    savePrivate(files(meDir).pending, { kch: '10010001', jxb_id: 'JXB001', at: '2026-12-29T12:00:00Z' });
    const rBadClear = await rawRequest(srv.port, 'POST', '/api/accounts/me/clear-pending', auth, { confirm: 'yes' });
    assert.equal(rBadClear.status, 400);
    const rOkClear = await rawRequest(srv.port, 'POST', '/api/accounts/me/clear-pending', auth, { confirm: 'CLEAR' });
    assert.equal(rOkClear.status, 200);
    assert.equal(rOkClear.json.state.accounts.find(a => a.name === 'me').pending, null);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI server handles corrupted session, missing choosed, stale lock, cache clear, and account deletion guards', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-ui-edge-');
  const cfgApi = createConfigApi(dir);
  const ui = createUiServer({
    configApi: cfgApi,
    token: 'tok-edge',
    captureSessionFn: async (cfg) => {
      const s = {
        tpl: { meta: { capturedAt: new Date().toISOString() }, query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
        state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'fresh' }] }
      };
      fs.mkdirSync(cfg.profileDir, { recursive: true });
      savePrivate(files(cfg.profileDir).session, s);
      return s;
    },
    createClientFn: (_cfg, tpl) => ({
      tpl,
      query: async () => ({ list: [] }),
      choosed: async () => []
    })
  });
  const srv = await ui.start();
  const auth = { 'X-JWXT-Token': 'tok-edge', 'Content-Type': 'application/json' };

  try {
    // Cannot delete last remaining account
    const rDelLast = await rawRequest(srv.port, 'DELETE', '/api/accounts/me', auth);
    assert.equal(rDelLast.status, 400);

    // Add target & corrupt session.dpapi -> /start returns clean 400 (not 500)
    await rawRequest(srv.port, 'POST', '/api/accounts/me/targets', auth, { kch: '101', kw: '数学' });
    const meDir = path.join(dir, 'accounts', 'me');
    fs.mkdirSync(meDir, { recursive: true });
    fs.writeFileSync(files(meDir).session, Buffer.from('not-valid-dpapi-bytes'));

    const stCorrupt = await rawRequest(srv.port, 'GET', '/api/state', auth);
    assert.equal(stCorrupt.json.accounts[0].sessionCorrupted, true);
    const rStartCorrupt = await rawRequest(srv.port, 'POST', '/api/accounts/me/start', auth, { confirmLive: true });
    assert.equal(rStartCorrupt.status, 400);
    assert.match(rStartCorrupt.json.error, /损坏|重新登录/);

    // Session without choosed blocks live start cleanly
    savePrivate(files(meDir).session, {
      tpl: { meta: { capturedAt: new Date().toISOString() }, query: { pairs: [['kklxdm', '10']] } },
      state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'ok' }] }
    });
    const rNoChoosed = await rawRequest(srv.port, 'POST', '/api/accounts/me/start', auth, { confirmLive: true });
    assert.equal(rNoChoosed.status, 400);
    assert.match(rNoChoosed.json.error, /已选课表/);

    // Login endpoint captures fresh session with choosed
    const rLogin = await rawRequest(srv.port, 'POST', '/api/accounts/me/login', auth, {});
    assert.equal(rLogin.status, 202);
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 50));
      const st = await rawRequest(srv.port, 'GET', '/api/state', auth);
      if (st.json.tasks.me.status === 'done') break;
    }
    const stAfterLogin = await rawRequest(srv.port, 'GET', '/api/state', auth);
    assert.equal(stAfterLogin.json.accounts[0].loggedIn, true);
    assert.equal(stAfterLogin.json.accounts[0].hasChoosed, true);

    // Clear cache preserves pending.dpapi
    savePrivate(files(meDir).list, [{ kch: '101' }]);
    savePrivate(files(meDir).pending, { kch: '101', jxb_id: 'A', at: '2026-12-29T12:00:00Z' });
    const rClearCache = await rawRequest(srv.port, 'POST', '/api/accounts/me/clear-cache', auth, {});
    assert.equal(rClearCache.status, 200);
    assert.equal(fs.existsSync(files(meDir).session), false);
    assert.equal(fs.existsSync(files(meDir).list), false);
    assert.equal(fs.existsSync(files(meDir).pending), true);

    // Create second account, verify pending blocks deleting 'me', while deleting 'acc2' succeeds
    await rawRequest(srv.port, 'POST', '/api/accounts', auth, { name: 'acc2' });
    const rDelPending = await rawRequest(srv.port, 'DELETE', '/api/accounts/me', auth);
    assert.equal(rDelPending.status, 400);
    assert.match(rDelPending.json.error, /待核对/);

    const rDel2 = await rawRequest(srv.port, 'DELETE', '/api/accounts/acc2', auth);
    assert.equal(rDel2.status, 200);
    assert.equal(rDel2.json.state.accounts.length, 1);

    // Stale lock unlock refuses live PID, allows dead PID
    fs.writeFileSync(files(meDir).lock, String(process.pid));
    const rAliveLock = await rawRequest(srv.port, 'POST', '/api/accounts/me/unlock-stale', auth, {});
    assert.equal(rAliveLock.status, 409);

    fs.writeFileSync(files(meDir).lock, '999999');
    const rDeadLock = await rawRequest(srv.port, 'POST', '/api/accounts/me/unlock-stale', auth, {});
    assert.equal(rDeadLock.status, 200);
    assert.equal(fs.existsSync(files(meDir).lock), false);

    // Chinese error message on invalid settings
    const rBadSetting = await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { watchIntervalMs: 100 });
    assert.equal(rBadSetting.status, 400);
    assert.match(rBadSetting.json.error, /持续监测间隔/);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI server handles target edit/delete, running-lock guard, scheduled countdown stop, start-all & course-detail sorting', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-ui-multi-');
  const cfgApi = createConfigApi(dir);
  const c1 = { kch: '2001', kch_id: '2001', kcmc: '艺术概论', jxb_id: 'J6', jxbmc: '2001-06', xf: '1' };
  const c2 = { kch: '2001', kch_id: '2001', kcmc: '艺术概论', jxb_id: 'J1', jxbmc: '2001-01', xf: '1' };
  const chosenByAcc = { me: [], friend1: [] };
  let detailMode = 'normal';

  const ui = createUiServer({
    configApi: cfgApi,
    token: 'tok-multi',
    queryFn: async () => [c1, c2],
    createClientFn: (cfg) => ({
      tpl: { query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
      choosed: async () => [...(chosenByAcc[cfg.account] || [])],
      detail: async () => {
        if (detailMode === 'noclass') throw new NoClassError('暂无教学班');
        if (detailMode === 'expired') throw new SessionExpiredError();
        return [
          { ...c1, do_jxb_id: 'D6', jsxx: '006/赵老师', jxbrl: '70', yxzrs: '70' },
          { ...c2, do_jxb_id: 'D1', jsxx: '001/钱老师', jxbrl: '70', yxzrs: '68' }
        ];
      },
      prepareSubmission: (_c, d) => d,
      submit: async d => {
        chosenByAcc[cfg.account].push(d);
        return { json: { flag: 1 } };
      }
    })
  });
  const srv = await ui.start();
  const auth = { 'X-JWXT-Token': 'tok-multi', 'Content-Type': 'application/json' };

  try {
    await rawRequest(srv.port, 'POST', '/api/accounts', auth, { name: 'friend1' });
    for (const acc of ['me', 'friend1']) {
      const accDir = path.join(dir, 'accounts', acc);
      fs.mkdirSync(accDir, { recursive: true });
      savePrivate(files(accDir).session, {
        tpl: { meta: { capturedAt: new Date().toISOString() }, query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
        state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'ok-' + acc }] }
      });
    }

    // Verify courses grouped (2 rows -> 1 course) and detail sorted numerically (2001-01 before 2001-06)
    const rList = await rawRequest(srv.port, 'GET', '/api/accounts/me/courses?refresh=1', auth);
    assert.equal(rList.json.count, 1);
    assert.equal(rList.json.totalRows, 2);
    const key = rList.json.courses[0].key;

    const rDet = await rawRequest(srv.port, 'POST', '/api/accounts/me/course-detail', auth, { courseKey: key });
    assert.equal(rDet.status, 200);
    assert.deepEqual(rDet.json.sections.map(s => s.jxbmc), ['2001-01', '2001-06']);

    // Verify NoClassError & SessionExpiredError responses in course-detail
    detailMode = 'noclass';
    const rNoCls = await rawRequest(srv.port, 'POST', '/api/accounts/me/course-detail', auth, { courseKey: key });
    assert.equal(rNoCls.status, 200);
    assert.deepEqual(rNoCls.json.sections, []);

    detailMode = 'expired';
    const rExp = await rawRequest(srv.port, 'POST', '/api/accounts/me/course-detail', auth, { courseKey: key });
    assert.equal(rExp.status, 401);
    assert.equal(rExp.json.code, 'SESSION_EXPIRED');
    detailMode = 'normal';

    // Target add, edit, delete
    await rawRequest(srv.port, 'POST', '/api/accounts/me/targets', auth, { kch: '2001', jxb: 'J1' });
    await rawRequest(srv.port, 'POST', '/api/accounts/me/targets', auth, { kch: '9999', kw: '临时' });
    const rEdit = await rawRequest(srv.port, 'PUT', '/api/accounts/me/targets/0', auth, { kch: '2001', jxb: 'J1', kw: '艺术概论', priority: 5 });
    assert.equal(rEdit.status, 200);
    assert.equal(rEdit.json.targets[0].priority, 5);
    const rDel = await rawRequest(srv.port, 'DELETE', '/api/accounts/me/targets/1', auth);
    assert.equal(rDel.status, 200);
    assert.equal(rDel.json.targets.length, 1);
    const rOutOfRange = await rawRequest(srv.port, 'DELETE', '/api/accounts/me/targets/9', auth);
    assert.equal(rOutOfRange.status, 404);

    // Scheduled countdown wait -> target modification blocked (409) -> stop cancels cleanly
    const future = new Date(Date.now() + 3600000);
    const pad = n => String(n).padStart(2, '0');
    const futureStr = future.getFullYear() + '-' + pad(future.getMonth() + 1) + '-' + pad(future.getDate()) + ' ' +
      pad(future.getHours()) + ':' + pad(future.getMinutes()) + ':' + pad(future.getSeconds());
    await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { startAt: futureStr });
    const rSchedStart = await rawRequest(srv.port, 'POST', '/api/accounts/me/start', auth, { confirmLive: true });
    assert.equal(rSchedStart.status, 202);
    const stWaiting = await rawRequest(srv.port, 'GET', '/api/state', auth);
    assert.equal(stWaiting.json.tasks.me.status, 'waiting_start');

    const rEditBusy = await rawRequest(srv.port, 'POST', '/api/accounts/me/targets', auth, { kch: '123' });
    assert.equal(rEditBusy.status, 409);

    await rawRequest(srv.port, 'POST', '/api/accounts/me/stop', auth, {});
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 40));
      const st = await rawRequest(srv.port, 'GET', '/api/state', auth);
      if (st.json.tasks.me.status === 'stopped') break;
    }
    const stStopped = await rawRequest(srv.port, 'GET', '/api/state', auth);
    assert.equal(stStopped.json.tasks.me.status, 'stopped');
    assert.equal(fs.existsSync(files(path.join(dir, 'accounts', 'me')).lock), false);

    // Clear schedule; start-all rejects while friend1 has no targets
    await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { startAt: '' });
    const rAllFail = await rawRequest(srv.port, 'POST', '/api/start-all', auth, { confirmLive: true });
    assert.equal(rAllFail.status, 400);
    assert.match(rAllFail.json.error, /friend1/);

    // Add target to friend1 -> start-all confirms BOTH accounts concurrently
    await rawRequest(srv.port, 'POST', '/api/accounts/friend1/targets', auth, { kch: '2001', jxb: 'J1' });
    const rAllOk = await rawRequest(srv.port, 'POST', '/api/start-all', auth, { confirmLive: true });
    assert.equal(rAllOk.status, 200);
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 50));
      const st = await rawRequest(srv.port, 'GET', '/api/state', auth);
      if (st.json.tasks.me.status === 'done' && st.json.tasks.friend1.status === 'done') break;
    }
    const stBoth = await rawRequest(srv.port, 'GET', '/api/state', auth);
    assert.equal(stBoth.json.tasks.me.status, 'done');
    assert.equal(stBoth.json.tasks.friend1.status, 'done');
    assert.equal(chosenByAcc.me.length, 1);
    assert.equal(chosenByAcc.friend1.length, 1);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI server auto-shuts down cleanly after last SSE client disconnects', async () => {
  const dir = makeTempDir('jwxt-ui-idle-');
  const ui = createUiServer({
    configApi: createConfigApi(dir),
    token: 'tok-idle',
    autoShutdownOnIdle: true,
    idleShutdownMs: 1500
  });
  const srv = await ui.start();
  let closed = false;
  srv.server.once('close', () => { closed = true; });
  try {
    const ac = new AbortController();
    const res = await fetch(srv.baseUrl + '/api/events?token=tok-idle', { signal: ac.signal });
    assert.equal(res.status, 200);
    await new Promise(r => setTimeout(r, 120));
    ac.abort();
    for (let i = 0; i < 40 && !closed; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(closed, true);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner stops cleanly with ScheduledEndError when stopAtMs is reached', async () => {
  const stopAtMs = Date.now() + 180;
  let polls = 0;
  await assert.rejects(
    run({
      cfg: {
        liveAuthorized: true,
        dryRun: false,
        watch: true,
        includeOpen: true,
        notify: false,
        watchIntervalMs: 1000,
        stopAt: '2099-01-01 00:00:00',
        stopAtMs,
        targets: [{ kch: '101', jxb: 'A' }]
      },
      query: async () => [{ kch: '101', kcmc: '数学' }],
      journal: { get: () => null, set: () => {}, clear: () => {} },
      log: () => {},
      once: false,
      client: {
        tpl: { choosed: { pairs: [] } },
        choosed: async () => [],
        detail: async () => { polls++; return [{ kch: '101', jxb_id: 'A', jxbrl: '50', yxzrs: '50' }]; }
      }
    }),
    ScheduledEndError
  );
  assert.ok(polls >= 1);
});

test('UI server validates stopAt order and auto-stops cleanly when stopAt arrives', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-ui-stopat-');
  const cfgApi = createConfigApi(dir);
  const sampleCourse = { kch: '101', kch_id: '101', kcmc: '数学', jxb_id: 'A' };

  const ui = createUiServer({
    configApi: cfgApi,
    token: 'tok-stopat',
    queryFn: async () => [sampleCourse],
    createClientFn: () => ({
      tpl: { query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
      choosed: async () => [],
      detail: async () => [{ ...sampleCourse, jxbrl: '50', yxzrs: '50' }]
    })
  });
  const srv = await ui.start();
  const auth = { 'X-JWXT-Token': 'tok-stopat', 'Content-Type': 'application/json' };
  const pad = n => String(n).padStart(2, '0');
  const fmt = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());

  try {
    const meDir = path.join(dir, 'accounts', 'me');
    fs.mkdirSync(meDir, { recursive: true });
    savePrivate(files(meDir).session, {
      tpl: { meta: { capturedAt: new Date().toISOString() }, query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
      state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'ok' }] }
    });
    await rawRequest(srv.port, 'POST', '/api/accounts/me/targets', auth, { kch: '101', jxb: 'A' });

    // Reject stopAt <= startAt
    const s1 = fmt(new Date(Date.now() + 600000));
    const eBad = fmt(new Date(Date.now() + 300000));
    const rBad = await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { startAt: s1, stopAt: eBad });
    assert.equal(rBad.status, 400);
    assert.match(rBad.json.error, /晚于定时开始/);

    // Set ONLY stopAt (~2s in the future) -> starts immediately and auto-stops cleanly!
    const soonStop = fmt(new Date(Date.now() + 2200));
    const rSet = await rawRequest(srv.port, 'PUT', '/api/accounts/me/settings', auth, { startAt: '', stopAt: soonStop });
    assert.equal(rSet.status, 200);
    assert.equal(rSet.json.state.accounts[0].settings.stopAt, soonStop);

    const rGo = await rawRequest(srv.port, 'POST', '/api/accounts/me/start', auth, { confirmLive: true });
    assert.equal(rGo.status, 202);
    let finalTask = null;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 120));
      const st = await rawRequest(srv.port, 'GET', '/api/state', auth);
      finalTask = st.json.tasks.me;
      if (finalTask.status === 'stopped') break;
    }
    assert.equal(finalTask.status, 'stopped');
    assert.match(finalTask.message, /定时结束/);
    assert.equal(fs.existsSync(files(meDir).lock), false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JwxtClient routes query, detail, and submission per captured category tab (major / gen-ed / micro-major)', async t => {
  const tpl = {
    meta: { gnmkdm: 'N253512' },
    pageFields: { xkxnm: '2026', xkxqm: '12', kklxdm: '10', xkkz_id: 'XKKZ_GENED', rwlx: '2', zyh_id: '0411' },
    query: { url: DEFAULT_ENDPOINTS.query, pairs: [['kklxdm', '10'], ['xkkz_id', 'XKKZ_GENED'], ['rwlx', '2'], ['zyh_id', '0411']] },
    choosed: { pairs: [] },
    tabs: [
      {
        id: '01:XKKZ_MAJOR', kklxdm: '01', name: '主修课程', xkkz_id: 'XKKZ_MAJOR', njdm_id: '2024', zyh_id: '0411',
        query: { url: DEFAULT_ENDPOINTS.query, pairs: [['kklxdm', '01'], ['xkkz_id', 'XKKZ_MAJOR'], ['rwlx', '1'], ['xkly', '1'], ['zyh_id', '0411']] },
        pageFields: { kklxdm: '01', kklxmc: '主修课程', xkkz_id: 'XKKZ_MAJOR', rwlx: '1', xkly: '1', rlkz: '1', zyh_id: '0411' }
      },
      {
        id: '10:XKKZ_GENED', kklxdm: '10', name: '通识选修课', xkkz_id: 'XKKZ_GENED', njdm_id: '2024', zyh_id: '0411',
        query: { url: DEFAULT_ENDPOINTS.query, pairs: [['kklxdm', '10'], ['xkkz_id', 'XKKZ_GENED'], ['rwlx', '2'], ['xkly', '0'], ['zyh_id', '0411']] },
        pageFields: { kklxdm: '10', kklxmc: '通识选修课', xkkz_id: 'XKKZ_GENED', rwlx: '2', xkly: '0', rlzlkz: '1', zyh_id: '0411' }
      },
      {
        id: '05:XKKZ_MICRO', kklxdm: '05', name: '微专业课程', xkkz_id: 'XKKZ_MICRO', njdm_id: '2024', zyh_id: '9901',
        query: { url: DEFAULT_ENDPOINTS.query, pairs: [['kklxdm', '05'], ['xkkz_id', 'XKKZ_MICRO'], ['rwlx', '2'], ['xkly', '0'], ['zyh_id', '9901']] },
        pageFields: { kklxdm: '05', kklxmc: '微专业课程', xkkz_id: 'XKKZ_MICRO', rwlx: '2', xkly: '0', zyh_id: '9901' }
      }
    ]
  };
  const client = new JwxtClient({ liveAuthorized: true, dryRun: false }, tpl, {
    cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'mock' }]
  });

  const sentBodies = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    const body = new URLSearchParams(opts.body);
    sentBodies.push({ path: new URL(url).pathname, kklxdm: body.get('kklxdm'), xkkz_id: body.get('xkkz_id'), rwlx: body.get('rwlx'), zyh_id: body.get('zyh_id') });
    if (url.includes('PartDisplay')) {
      return new Response(JSON.stringify({ tmpList: [{ kch: 'C_' + body.get('kklxdm'), kcmc: '课_' + body.get('kklxdm'), jxb_id: 'J_' + body.get('kklxdm') }] }));
    }
    return new Response(JSON.stringify([{ kch: 'C_' + body.get('kklxdm'), jxb_id: 'J_' + body.get('kklxdm'), do_jxb_id: 'DO_' + body.get('kklxdm'), jxbrl: '50', yxzrs: '40' }]));
  });

  const majorRes = await client.query('01:XKKZ_MAJOR');
  const microRes = await client.query('05:XKKZ_MICRO');
  assert.equal(majorRes.list[0]._kklxmc, '主修课程');
  assert.equal(microRes.list[0]._kklxmc, '微专业课程');

  const majorDetail = await client.detail(majorRes.list[0]);
  const microDetail = await client.detail(microRes.list[0]);

  const majorSub = client.prepareSubmission(majorRes.list[0], majorDetail[0]);
  const microSub = client.prepareSubmission(microRes.list[0], microDetail[0]);

  assert.equal(getPair(majorSub.pairs, 'kklxdm'), '01');
  assert.equal(getPair(majorSub.pairs, 'xkkz_id'), 'XKKZ_MAJOR');
  assert.equal(getPair(majorSub.pairs, 'rwlx'), '1');
  assert.equal(getPair(majorSub.pairs, 'zyh_id'), '0411');

  assert.equal(getPair(microSub.pairs, 'kklxdm'), '05');
  assert.equal(getPair(microSub.pairs, 'xkkz_id'), 'XKKZ_MICRO');
  assert.equal(getPair(microSub.pairs, 'zyh_id'), '9901');

  // Query & detail requests both sent exact per-category xkkz_id & zyh_id
  assert.equal(sentBodies[0].xkkz_id, 'XKKZ_MAJOR');
  assert.equal(sentBodies[1].xkkz_id, 'XKKZ_MICRO');
  assert.equal(sentBodies[1].zyh_id, '9901');
  assert.equal(sentBodies[2].xkkz_id, 'XKKZ_MAJOR');
  assert.equal(sentBodies[3].xkkz_id, 'XKKZ_MICRO');
});

test('captureSession skips empty major tab without blocking micro-major tab capture', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-cap-tabs-');
  const ctx = new EventEmitter();
  const browserType = {
    launch: async () => ({
      newContext: async () => ctx,
      close: async () => {}
    })
  };
  let activeTab = '通识选修课';
  const emitQuery = (kklxdm, xkkz) => ctx.emit('request', {
    method: () => 'POST',
    url: () => DEFAULT_ORIGIN + DEFAULT_ENDPOINTS.query,
    postData: () => `kklxdm=${kklxdm}&xkkz_id=${xkkz}&rwlx=2`,
    headers: () => ({})
  });
  const frame = {
    url: () => DEFAULT_ORIGIN + '/jwglxt/xsxk/zzxkyzb_cxZzxkYzbIndex.html',
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('nav_tab') && src.includes('onclick.match')) {
        return [
          { index: 0, name: '通识选修课', kklxdm: '10', xkkz_id: 'XK_GENED', njdm_id: '2024', zyh_id: '0411' },
          { index: 1, name: '主修课程', kklxdm: '01', xkkz_id: 'XK_MAJOR', njdm_id: '2024', zyh_id: '0411' },
          { index: 2, name: '微专业课程', kklxdm: '05', xkkz_id: 'XK_MICRO', njdm_id: '2024', zyh_id: '9901' }
        ];
      }
      if (src.includes('scrollIntoView') && arg) {
        activeTab = arg.name;
        // Simulate 主修课程 having no fields / firing NO query, while 微专业课程 fires its real query!
        if (arg.name === '微专业课程') emitQuery('05', 'XK_MICRO');
        return true;
      }
      if (src.includes('input[type=hidden]')) {
        if (activeTab === '微专业课程') return { kklxdm: '05', kklxmc: '微专业课程', xkkz_id: 'XK_MICRO', zyh_id: '9901' };
        return { kklxdm: '10', kklxmc: '通识选修课', xkkz_id: 'XK_GENED', zyh_id: '0411' };
      }
      return '';
    }
  };
  const page = {
    goto: async () => {
      emitQuery('10', 'XK_GENED');
      ctx.emit('request', { method: () => 'POST', url: () => DEFAULT_ORIGIN + DEFAULT_ENDPOINTS.choosed, postData: () => null, headers: () => ({}) });
    },
    waitForTimeout: async () => {},
    url: () => DEFAULT_ORIGIN + '/jwglxt/xsxk/zzxkyzb_cxZzxkYzbIndex.html',
    frames: () => [frame],
    evaluate: async () => 'test-agent'
  };
  ctx.pages = () => [page];
  ctx.newPage = async () => page;
  ctx.cookies = async () => [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'ok' }];

  try {
    const session = await captureSession({ browserPath: process.execPath, profileDir: dir }, () => {}, browserType);
    const names = (session.tpl.tabs || []).map(t => t.name);
    assert.deepEqual(names, ['通识选修课', '微专业课程']);
    assert.equal(session.tpl.tabs[1].xkkz_id, 'XK_MICRO');
    assert.equal(session.tpl.tabs[1].zyh_id, '9901');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-category query skips unavailable major tab and still returns gen-ed and micro-major courses', async () => {
  const tpl = {
    tabs: [
      { id: '10:XK_GENED', kklxdm: '10', name: '通识选修课' },
      { id: '01:XK_MAJOR', kklxdm: '01', name: '主修课程' },
      { id: '05:XK_MICRO', kklxdm: '05', name: '微专业课程' }
    ]
  };
  const client = {
    cfg: { account: 'me', kklxdm: '' },
    tpl,
    queryAll: async cat => {
      if (cat === '01:XK_MAJOR') throw new RejectedError('查询接口返回 0：主修暂未开放');
      if (cat === '10:XK_GENED') return { list: [{ kch: '2001', kcmc: '艺术概论', jxb_id: 'G1', kklxdm: '10', _kklxmc: '通识选修课' }] };
      if (cat === '05:XK_MICRO') return { list: [{ kch: '3001', kcmc: '微专业导论', jxb_id: 'W1', kklxdm: '05', _kklxmc: '微专业课程' }] };
      return { list: [] };
    }
  };
  const list = await grabQuery(client);
  assert.deepEqual(list.map(c => c.kcmc), ['艺术概论', '微专业导论']);
});

test('UI server supports server-side teacher/keyword search via ZFSoft filter_list[0] without overwriting full cache', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('jwxt-ui-search-');
  const cfgApi = createConfigApi(dir);
  let lastOverrides = null;
  const ui = createUiServer({
    configApi: cfgApi,
    token: 'tok-search',
    queryFn: async (client) => {
      lastOverrides = client.cfg.queryOverrides || null;
      if (lastOverrides && lastOverrides['filter_list[0]'] === '网络教师') {
        return [{ kch: '90001001', kch_id: '90001001', kcmc: '在线示范课', jxb_id: 'W1', jxbmc: '90001001-01', kklxdm: '10', _kklxmc: '通识选修课' }];
      }
      return [
        { kch: '1001', kch_id: '1001', kcmc: '高等数学', jxb_id: 'A1', kklxdm: '10' },
        { kch: '90001001', kch_id: '90001001', kcmc: '在线示范课', jxb_id: 'W1', kklxdm: '10' }
      ];
    },
    createClientFn: (cfg, tpl) => ({
      cfg,
      tpl,
      detail: async (c) => [{ ...c, jsxx: 'ls001/网络教师', jxbrl: '800', yxzrs: '37' }]
    })
  });
  const srv = await ui.start();
  const auth = { 'X-JWXT-Token': 'tok-search', 'Content-Type': 'application/json' };
  try {
    const meDir = path.join(dir, 'accounts', 'me');
    fs.mkdirSync(meDir, { recursive: true });
    savePrivate(files(meDir).session, {
      tpl: { meta: { capturedAt: new Date().toISOString() }, query: { pairs: [['kklxdm', '10']] }, choosed: { pairs: [] } },
      state: { cookies: [{ domain: 'jwxt.nbt.edu.cn', name: 'sid', value: 'ok' }] }
    });

    // Full list has 2 courses
    const rFull = await rawRequest(srv.port, 'GET', '/api/accounts/me/courses?refresh=1', auth);
    assert.equal(rFull.status, 200);
    assert.equal(rFull.json.count, 2);

    // Server search passes filter_list[0]=网络教师 and returns 1 match
    const rSearch = await rawRequest(srv.port, 'GET', '/api/accounts/me/courses?q=' + encodeURIComponent('网络教师'), auth);
    assert.equal(rSearch.status, 200);
    assert.equal(rSearch.json.serverSearch, true);
    assert.equal(rSearch.json.count, 1);
    assert.equal(lastOverrides['filter_list[0]'], '网络教师');

    // Detail on the server-search result works immediately
    const rDet = await rawRequest(srv.port, 'POST', '/api/accounts/me/course-detail', auth, { courseKey: rSearch.json.courses[0].key });
    assert.equal(rDet.status, 200);
    assert.match(rDet.json.sections[0].teacher, /网络教师/);

    // Full cache was NOT overwritten by the search
    const rCached = await rawRequest(srv.port, 'GET', '/api/accounts/me/courses?refresh=0', auth);
    assert.equal(rCached.json.count, 2);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI help and argument validation remain intact', () => {
  const root = path.resolve(__dirname, '..');
  const help = spawnSync(process.execPath, [path.join(root, 'grab.js'), 'help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /node grab\.js ui/);
  assert.match(help.stdout, /node grab\.js check/);

  const badFlag = spawnSync(process.execPath, [path.join(root, 'grab.js'), 'run', '--unknown-flag'], { encoding: 'utf8' });
  assert.notEqual(badFlag.status, 0);
});
