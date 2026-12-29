#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { normalizeTargets, teacherText, targetLabel, getPair } = require('./lib/params');
const { JwxtClient, SessionExpiredError, StopError, RateLimitError, TransientReadError } = require('./lib/http');
const { captureSession, profilePaths } = require('./lib/capture');
const { acquire, readPrivate, savePrivate, releaseAll } = require('./lib/local');
const { run, createGate, sleep, ScheduledEndError } = require('./lib/runner');
const {
  APP_DIR, DATA_DIR, CONFIG_FILE, ACCOUNT_RE, sanitizeLogText,
  checkAccountName, numOr, parseStart, loadRawConfig, saveRawConfig,
  loadConfig: loadConfigCore, knownAccounts, accountNames, numSetting,
  effectiveWaitMs, accountTargetsRaw, cleanRawTargets
} = require('./lib/config');

const ROOT = APP_DIR;

function log(msg, level = 'INFO', account = '') {
  const text = sanitizeLogText(msg);
  console.log('[' + new Date().toLocaleTimeString('zh-CN', {hour12:false}) + '] ' +
    (account ? '[' + account + '] ' : '') + '[' + level + '] ' + text);
}

function loadConfig(account) {
  return loadConfigCore(account, msg => log(msg, 'WARN'));
}

function parseCli(args) {
  var flags = Object.create(null);
  var opts = { account: '', accounts: [] };
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (a === '--account' || a === '-a') {
      opts.account = args[++i] || '';
      if (!opts.account) throw new Error('--account 后面需要跟账号名');
    } else if (a.indexOf('--account=') === 0) {
      opts.account = a.slice(10);
    } else if (a === '--accounts') {
      opts.accounts = String(args[++i] || '').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    } else if (a.indexOf('--accounts=') === 0) {
      opts.accounts = a.slice(11).split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    } else {
      flags[a] = true;
    }
  }
  if (opts.account.startsWith('--') || opts.accounts.some(n => n.startsWith('--'))) throw new Error('缺少有效账号名。');
  if (args.includes('--account=') || args.includes('--accounts=') || args.includes('--accounts') && !opts.accounts.length) throw new Error('账号参数不能为空。');
  for (const flag of Object.keys(flags)) {
    if (!['--watch','--include-open','--all','--all-accounts','--dry','--live','--once','--no-auto-login','--launcher','--no-open','--help','-h'].includes(flag))
      throw new Error('未知参数，请查看 help。');
  }
  return { flags, opts };
}

function createPrompter() {
  var rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  var closed = false;
  var pending = null;
  rl.on('close', function () {
    closed = true;
    if (pending) { var r = pending; pending = null; r(''); }
  });
  return {
    ask: function (q) {
      return new Promise(function (resolve) {
        if (closed) { resolve(''); return; }
        pending = resolve;
        try {
          rl.question(q, function (ans) { pending = null; resolve(String(ans).trim()); });
        } catch (e) { pending = null; resolve(''); }
      });
    },
    close: function () { try { rl.close(); } catch (e) { /* ignore */ } }
  };
}

async function timeSettingsMenu(io, state) {
  while (true) {
    var raw = loadRawConfig();
    var acc = state.current;
    var specs = [
      { label: '监测间隔（自动选课/只读监测每轮间隔）', cur: numSetting(raw, acc, 'watchIntervalMs', 1000), apply: function (ov, v) { ov.watchIntervalMs = v; } },
      { label: '满员/无名额后等待', cur: effectiveWaitMs(raw, acc), apply: function (ov, v) { ov.cooldownMs = v; ov.noClassCooldownMs = v; } },
      { label: '被学校限流后首次退避', cur: numSetting(raw, acc, 'watchRateLimitBackoffMs', 300000), apply: function (ov, v) { ov.watchRateLimitBackoffMs = v; } },
      { label: '教务异常网页后首次退避', cur: numSetting(raw, acc, 'watchHtmlBackoffMs', 60000), apply: function (ov, v) { ov.watchHtmlBackoffMs = v; } },
      { label: '单次预检的查询间隔', cur: numSetting(raw, acc, 'intervalMs', 1500), apply: function (ov, v) { ov.intervalMs = v; } },
      { label: '单次预检的异常等待', cur: numSetting(raw, acc, 'errorCooldownMs', 5000), apply: function (ov, v) { ov.errorCooldownMs = v; } },
      { label: '单次预检最长运行', cur: numSetting(raw, acc, 'maxRunMs', 900000), apply: function (ov, v) { ov.maxRunMs = v; } }
    ];
    console.log('\n--- 时间设置 · 账号 ' + acc + ' ---');
    for (var i = 0; i < specs.length; i++) {
      console.log('  [' + (i + 1) + '] ' + specs[i].label + '：' + (specs[i].cur / 1000) + ' 秒');
    }
    console.log('  [0] 返回');
    var ch = await io.ask('输入序号修改，直接回车返回: ');
    if (ch === '' || ch === '0') break;
    var idx = parseInt(ch, 10);
    if (!isFinite(idx) || idx < 1 || idx > specs.length) { console.log('序号无效。'); continue; }
    var sp = specs[idx - 1];
    var ans = await io.ask(sp.label + ' 新值（秒，当前 ' + (sp.cur / 1000) + '，回车取消）: ');
    if (ans === '') continue;
    var v = Number(String(ans).replace(/[秒sS]/g, '').trim());
    if (!isFinite(v) || v < 1 || v > 3600) { console.log('输入无效：请输入 1 到 3600 之间的秒数，或直接回车取消。'); continue; }
    var ov = raw.accounts[acc] || (raw.accounts[acc] = {});
    sp.apply(ov, Math.round(v * 1000));
    saveRawConfig(raw);
    console.log('已保存：' + sp.label + ' = ' + v + ' 秒（下次启动生效）。');
  }
}

async function manageTargets(io, raw, acc) {
  if (!raw.accounts[acc]) raw.accounts[acc] = {};
  var ov = raw.accounts[acc];
  while (true) {
    var rawList = cleanRawTargets(ov.targets ?? raw.targets);
    var norm = normalizeTargets(rawList);
    console.log('\n--- 管理目标课程（账号: ' + acc + '）---');
    if (!norm.length) {
      console.log('  当前没有目标课程。');
    } else {
      for (var i = 0; i < norm.length; i++) console.log('  [' + (i + 1) + '] ' + targetLabel(norm[i]));
    }
    console.log('  [1] 添加目标课程');
    console.log('  [2] 删除某个目标课程');
    console.log('  [0] 返回主菜单');
    var ch = await io.ask('请选择: ');
    if (ch === '' || ch === '0') break;
    if (ch === '1') {
      console.log('\n提示：至少填一项。不知道课程号可以只填课程名关键词；教师可填姓名或工号。');
      var obj = {};
      var kch = await io.ask('课程号 kch（例如 10010001，不知道直接回车）: ');
      if (kch) obj.kch = kch;
      var kw = await io.ask('课程名关键词 kw（例如 艺术概论，不填直接回车）: ');
      if (kw) obj.kw = kw;
      var teacher = await io.ask('教师姓名或工号 teacher（例如 张老师 或 00123，不填直接回车）: ');
      if (teacher) obj.teacher = teacher;
      var jxbmc = await io.ask('教学班名称关键词 jxbmc（例如 10010001-01，不填直接回车）: ');
      if (jxbmc) obj.jxbmc = jxbmc;
      var jxb = await io.ask('教学班ID jxb_id（32位，不知道直接回车）: ');
      if (jxb) obj.jxb = jxb;
      if (!Object.keys(obj).length) {
        console.log('没有填写任何条件，已取消。');
      } else {
        var nextList = cleanRawTargets(ov.targets ?? raw.targets);
        nextList.push(obj);
        ov.targets = nextList;
        saveRawConfig(raw);
        console.log('已添加目标: ' + targetLabel(normalizeTargets([obj])[0]));
        var hasSession = false;
        try { hasSession = !!readPrivate(profilePaths(loadConfig(acc)).session); } catch (e) { hasSession = false; }
        if (hasSession) {
          console.log('\n正在查询一轮，确认课表里有没有这门课（只读，不提交）...');
          await runChildInherit([path.join(ROOT, 'grab.js'), 'run', '--account', acc, '--dry', '--once']);
        } else {
          console.log('尚未登录，暂时无法查询。请先用主菜单 [1] 登录。');
        }
        await io.ask('\n按回车继续...');
      }
    } else if (ch === '2') {
      if (!norm.length) { console.log('当前没有可删除的目标。'); continue; }
      var idxAns = await io.ask('请输入要删除的序号（直接回车取消）: ');
      if (idxAns === '') continue;
      var idx = parseInt(idxAns, 10);
      if (!isFinite(idx) || idx < 1 || idx > norm.length) { console.log('序号无效。'); continue; }
      var delList = cleanRawTargets(ov.targets ?? raw.targets);
      var removed = delList.splice(idx - 1, 1)[0];
      ov.targets = delList;
      saveRawConfig(raw);
      console.log('已删除: ' + targetLabel(normalizeTargets([removed])[0]));
    } else {
      console.log('无效输入，请重新选择。');
    }
  }
}

function showEffectiveSettings(raw, acc) {
  var intervalSec = numSetting(raw, acc, 'intervalMs', 1500) / 1000;
  var cooldownSec = numSetting(raw, acc, 'cooldownMs', 3000) / 1000;
  var noClassSec = numSetting(raw, acc, 'noClassCooldownMs', 60000) / 1000;
  var errorSec = numSetting(raw, acc, 'errorCooldownMs', 5000) / 1000;
  var tlist = normalizeTargets(accountTargetsRaw(raw, acc));
  console.log('\n--- 当前账号生效设置（账号: ' + acc + '）---');
  console.log('查询时间（查询间隔）: ' + intervalSec + ' 秒');
  console.log('明确满员后最短等待: ' + cooldownSec + ' 秒');
  console.log('无名额/无教学班等待: ' + noClassSec + ' 秒');
  console.log('异常等待: ' + errorSec + ' 秒');
  console.log('目标课程:');
  if (!tlist.length) console.log('  （未设置）');
  for (var i = 0; i < tlist.length; i++) console.log('  ' + (i + 1) + '. ' + targetLabel(tlist[i]));
  var ov = raw.accounts[acc] || {};
  console.log('当前账号单独覆盖项: ' + (Object.keys(ov).length ? Object.keys(ov).join('、') : '（无，使用全局默认）'));
  console.log('持续监测间隔秒数: ' + numSetting(raw, acc, 'watchIntervalMs', 1000) / 1000);
  console.log('普通预检最长运行秒数: ' + numSetting(raw, acc, 'maxRunMs', 900000) / 1000);
  console.log('配置文件路径: ' + CONFIG_FILE);
}

function printMenuHeader(raw, acc) {
  var accounts = knownAccounts(raw);
  var tlist = normalizeTargets(accountTargetsRaw(raw, acc));
  var watchSec = numSetting(raw, acc, 'watchIntervalMs', 1000) / 1000;
  var waitSec = effectiveWaitMs(raw, acc) / 1000;
  var ov = raw.accounts && raw.accounts[acc] ? raw.accounts[acc] : {};
  var startAt = (ov.startAt !== undefined ? ov.startAt : raw.startAt) || '立即';
  console.log('\n============================================================');
  console.log('  nbt-Course 选课助手');
  console.log('============================================================');
  console.log('  账号: ' + acc + '    账号列表: ' + accounts.join(', '));
  console.log('  查询间隔: ' + watchSec + ' 秒    满员等待: ' + waitSec + ' 秒    定时: ' + startAt);
  console.log('  目标课程: ' + (tlist.length ? tlist.length + ' 个' : '未设置'));
  for (var i = 0; i < tlist.length; i++) console.log('    ' + (i + 1) + ') ' + targetLabel(tlist[i]));
  console.log('------------------------------------------------------------');
}

async function startMenu(io, state) {
  while (true) {
    var raw = loadRawConfig();
    var acc = state.current;
    var tlist = normalizeTargets(accountTargetsRaw(raw, acc));
    console.log('\n--- 开始选课 · 账号 ' + acc + ' ---');
    if (!tlist.length) console.log('  还没有目标课程，请先返回主菜单选 [3] 设置。');
    console.log('  [1] 确认课程（一轮只读：查课表+详情，不提交）');
    console.log('  [2] 自动选课（当前账号）');
    console.log('  [3] 自动选课（全部账号）');
    console.log('  [0] 返回');
    var choice = await io.ask('请选择: ');
    if (choice === '' || choice === '0') break;
    if (!tlist.length && ['1', '2'].includes(choice)) {
      console.log('请先设置目标课程（主菜单 [3]）。');
      continue;
    }
    if (choice === '1') {
      await runChildInherit([path.join(ROOT, 'grab.js'), 'run', '--account', acc, '--dry', '--once']);
    } else if (choice === '2') {
      if (!/^y$/i.test(await io.ask('确认用账号 ' + acc + ' 自动选课？输入 Y 继续: '))) { console.log('已取消。'); continue; }
      await runChildInherit([path.join(ROOT, 'grab.js'), 'run', '--account', acc, '--live']);
    } else if (choice === '3') {
      if (!/^y$/i.test(await io.ask('确认全部账号并行自动选课？输入 Y 继续: '))) { console.log('已取消。'); continue; }
      await runChildInherit([path.join(ROOT, 'grab.js'), 'run', '--all', '--live']);
    } else {
      console.log('无效输入，请重新选择。');
      continue;
    }
    await io.ask('\n按回车返回...');
  }
}

async function settingsMenu(io, state) {
  while (true) {
    var raw = loadRawConfig();
    var acc = state.current;
    console.log('\n--- 设置与维护 · 账号 ' + acc + ' ---');
    console.log('  [1] 时间设置（查询间隔 / 等待 / 退避）');
    console.log('  [2] 切换 / 新增账号');
    console.log('  [3] 设置定时启动（本机时间）');
    console.log('  [4] 查看完整生效设置');
    console.log('  [5] 查看或处理待核对记录');
    console.log('  [6] 清除登录会话和课程缓存');
    console.log('  [0] 返回');
    var choice = await io.ask('请选择: ');
    if (choice === '' || choice === '0') break;

    if (choice === '1') {
      await timeSettingsMenu(io, state);
    } else if (choice === '2') {
      var accounts = knownAccounts(raw);
      console.log('\n已有账号: ' + accounts.join(', '));
      var targetAcc = await io.ask('输入要切换或新增的账号名（直接回车取消）: ');
      if (targetAcc) {
        try {
          checkAccountName(targetAcc);
          if (accounts.some(function (name) { return name !== targetAcc && name.toLowerCase() === targetAcc.toLowerCase(); })) throw new Error('该名称与已有账号仅大小写不同。');
          if (!raw.accounts[targetAcc]) { raw.accounts[targetAcc] = {}; saveRawConfig(raw); }
          state.current = targetAcc;
          console.log('已切换到账号: ' + targetAcc);
        } catch (e) { console.log(e.message); }
      }
    } else if (choice === '3') {
      var start = await io.ask('自动选课开始时间 YYYY-MM-DD HH:mm:ss（留空取消定时）: ');
      if (start && !(parseStart(start) > Date.now())) { console.log('请输入有效的未来时间，例如 2026-12-29 09:00:00。'); continue; }
      raw.accounts[acc] || (raw.accounts[acc] = {});
      raw.accounts[acc].startAt = start;
      saveRawConfig(raw);
      console.log(start ? ('已保存定时：' + start + '。需保持本程序运行。') : '已取消定时。');
    } else if (choice === '4') {
      showEffectiveSettings(raw, acc);
      await io.ask('\n按回车返回...');
    } else if (choice === '5') {
      var paths = profilePaths(loadConfig(acc));
      fs.mkdirSync(paths.dir, { recursive: true });
      var release = acquire(paths.lock);
      try {
        var record = readPrivate(paths.pending);
        if (!record) console.log('无待核对记录。');
        else {
          console.log('待核对时间 ' + record.at + '，课程 ' + (record.kch || record.kch_id) + '，教学班 ' + record.jxb_id);
          var confirm = await io.ask('请先核实官方课表。确定已处理并允许下次重新判断时输入 CLEAR: ');
          if (confirm === 'CLEAR') { fs.rmSync(paths.pending, { force: true }); console.log('已清除待核对记录。'); }
        }
      } finally { release(); }
      await io.ask('\n按回车返回...');
    } else if (choice === '6') {
      var paths2 = profilePaths(loadConfig(acc));
      fs.mkdirSync(paths2.dir, { recursive: true });
      var release2 = acquire(paths2.lock);
      try {
        if (await io.ask('确认清除登录会话和课程缓存？输入 Y: ') === 'Y') {
          for (var file of [paths2.session, paths2.list]) fs.rmSync(file, { force: true });
          console.log('已清除，待核对记录不受影响。');
        }
      } finally { release2(); }
      await io.ask('\n按回车返回...');
    } else {
      console.log('无效输入，请重新选择。');
    }
  }
}

async function interactiveMenu() {
  var io = createPrompter();
  var raw = loadRawConfig();
  var accounts = knownAccounts(raw);
  var state = { current: accounts[0] || '' };
  if (!state.current) {
    console.log('\n还没有账号配置。先给这个账号起个备注名（只用于本机区分，不是学号）。');
    var name = await io.ask('账号备注名（直接回车使用 me）: ');
    if (!name) name = 'me';
    try { checkAccountName(name); } catch (e) { console.log(e.message + '，已使用 me。'); name = 'me'; }
    raw.accounts[name] = {};
    saveRawConfig(raw);
    state.current = name;
  }
  try {
    while (true) {
      raw = loadRawConfig();
      accounts = knownAccounts(raw);
      if (accounts.indexOf(state.current) < 0) state.current = accounts[0] || state.current;
      printMenuHeader(raw, state.current);
      console.log('  [1] 登录账号（弹出浏览器，完成本人统一认证）');
      console.log('  [2] 查看可选课程');
      console.log('  [3] 设置目标课程');
      console.log('  [4] 开始选课（确认课程 / 自动选课）');
      console.log('  [5] 设置与维护（时间 / 账号 / 定时 / 记录）');
      console.log('  [0] 退出');
      var choice = await io.ask('请输入序号后回车: ');
      if (choice === '' || choice === '0') break;
      if (choice === '1') {
        await runChildInherit([path.join(ROOT, 'grab.js'), 'login', '--account', state.current]);
        await io.ask('\n按回车返回菜单...');
      } else if (choice === '2') {
        await runChildInherit([path.join(ROOT, 'grab.js'), 'list', '--account', state.current]);
        await io.ask('\n按回车返回菜单...');
      } else if (choice === '3') {
        await manageTargets(io, raw, state.current);
      } else if (choice === '4') {
        await startMenu(io, state);
      } else if (choice === '5') {
        await settingsMenu(io, state);
      } else {
        console.log('无效输入，请重新选择。');
      }
    }
  } finally {
    io.close();
  }
}

function printHelp() {
  console.log([
    '用法（推荐双击 选课助手.exe 打开图形界面，也可用 jwxt.cmd / node grab.js）:',
    '  node grab.js ui                             启动本地图形界面（默认自动打开桌面窗口）',
    '  node grab.js menu                           打开命令行交互菜单',
    '  node grab.js login                          默认账号登录并采集模板（会话存根目录）',
    '  node grab.js login --account NAME           指定账号登录，会话存 accounts/NAME/',
    '  node grab.js login --all                    依次登录 config.json accounts 里的全部账号',
    '  node grab.js list [--account NAME] [--all]  查询可选课程；--all 表示打印全部课程',
    '  node grab.js run [--account NAME]           单账号轮询；默认只预检，必须显式 --live 才能提交',
    '  node grab.js run --account NAME --live      持续自动选课，含首轮余量，Ctrl+C 停止',
    '  node grab.js run --all [--live]             多账号并行选课（各账号独立限速，互不排队）',
    '  node grab.js run --accounts me,friend1 --live   只并行指定账号',
    '  node grab.js run --account me --watch       持续只读监测教学班余量，Ctrl+C 停止',
    '  node grab.js run --account me --watch --live  开放期自动选新增名额，加 --include-open 包含首轮已有名额',
    '  node grab.js run --once                     只跑一轮查询/尝试',
    '  node grab.js check [--account NAME]         一轮确认：查课表+详情，报告找到/未找到，不提交（别名 confirm）',
    '',
    'config.json 示例（每个账号可覆盖 targets 等字段）:',
    '  "targets": [ { "kch": "10010001", "teacher": "" } ],',
    '  "accounts": {',
    '    "me":      { "targets": [ { "kch": "10010001" } ] },',
    '    "friend1": { "targets": [ { "kw": "摄影" } ], "intervalMs": 1800 }',
    '  }',
    '  kch=课程号(精确)，jxb=教学班jxb_id(精确)，kw=课程名/教学班名关键词，jxbmc=教学班名称关键词',
    '  teacher=教师姓名或工号精确匹配(可选，支持 jsxx 里的 工号/姓名 格式)',
    '  同一课程号分上/下学期的，用 list 查到的 jxb_id 精确指定教学班；jxbmc/teacher 可辅助区分',
    '  kklxdm 留空表示沿用选课页模板里的课程类别；也可填 "10" 或 ["10","11"]',
    '',
    '首次使用: 编辑 config.json -> jwxt login --account me -> jwxt list --account me -> jwxt run --account me --live',
    '每个账号必须各自完成一次统一认证登录；账号之间会话和选课上下文完全独立。',
    'session.dpapi 保存受保护的登录会话，请勿外传账号文件。'
  ].join('\n'));
}

function categories(cfg, tpl) {
  var v = cfg.kklxdm;
  if (Array.isArray(v)) return v.map(function (x) { return String(x).trim(); }).filter(Boolean);
  if (v !== undefined && v !== null && String(v).trim() !== '') {
    return String(v).split(/[,\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  }
  if (tpl && Array.isArray(tpl.tabs) && tpl.tabs.length) {
    var targets = normalizeTargets(cfg.targets);
    if (targets.length && targets.every(function (t) { return t.kklxdm && t.kklxdm.length; })) {
      var needed = new Set();
      targets.forEach(function (t) { t.kklxdm.forEach(function (k) { needed.add(String(k)); }); });
      var matched = tpl.tabs.filter(function (tab) { return needed.has(String(tab.kklxdm)) || needed.has(String(tab.id)); }).map(function (tab) { return tab.id || tab.kklxdm; });
      if (matched.length) return matched;
    }
    return tpl.tabs.map(function (tab) { return tab.id || tab.kklxdm; }).filter(Boolean);
  }
  var tplVal = tpl.query && tpl.query.pairs ? getPair(tpl.query.pairs, 'kklxdm') : '';
  if (!tplVal && tpl.pageFields) tplVal = tpl.pageFields.kklxdm;
  return [tplVal ? String(tplVal) : ''];
}

function dedupeCourses(list) {
  var seen = {};
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    var key = JSON.stringify([c.kch_id,c.kch,c.jxb_id,c.xkxnm,c.xkxqm,c.kklxdm]);
    if (seen[key]) continue;
    seen[key] = true;
    out.push(c);
  }
  return out;
}

function courseLine(c, idx) {
  var teacher = teacherText(c);
  var remain = '';
  if (c.syrs !== undefined && c.syrs !== null) remain = '余' + c.syrs;
  else if (c.jxbrl !== undefined && c.jxbrl !== null) remain = '容量' + c.jxbrl;
  var extra = [];
  if (c.xf !== undefined && c.xf !== null && String(c.xf) !== '') extra.push('学分' + c.xf);
  if (c.kklxdm !== undefined && c.kklxdm !== null && String(c.kklxdm) !== '') extra.push('类别' + c.kklxdm);
  var term = [c.xkxnm, c.xkxqm].filter(function (v) { return v !== undefined && v !== null && String(v) !== ''; }).join('-');
  if (term) extra.push('学期' + term);
  return (idx !== undefined ? idx + '. ' : '') +
    (c.kch || c.kch_id || '-') + ' | ' + (c.kcmc || '-') +
    ' | 教学班:' + (c.jxbmc || '-') +
    ' | 教师:' + (teacher || '-') +
    ' | ' + (c.sksj || '-') +
    ' | ' + (c.jxdd || '-') +
    ' | jxb_id=' + (c.jxb_id || '') +
    (remain ? ' | ' + remain : '') +
    (extra.length ? ' | ' + extra.join(' | ') : '');
}

function runChildInherit(childArgs) {
  return new Promise(function (resolve) {
    var child = spawn(process.execPath, childArgs, {
      cwd: DATA_DIR,
      stdio: 'inherit',
      env: Object.assign({}, process.env, { JWXT_ACCOUNT: '' })
    });
    child.on('error', function (err) {
      log('无法启动子进程: ' + err.message, 'ERR');
      resolve(1);
    });
    child.on('close', function (code) { resolve(code === null ? 1 : code); });
  });
}

async function query(client) {
  const all = [];
  const cats = categories(client.cfg, client.tpl);
  if (!cats.length) throw new StopError('课程类别为空。');
  let succeeded = 0;
  let lastErr = null;
  for (const cat of cats) {
    try {
      all.push(...(await client.queryAll(cat)).list);
      succeeded++;
    } catch (e) {
      if (cats.length <= 1 || e instanceof SessionExpiredError || e instanceof RateLimitError || e instanceof TransientReadError) {
        throw e;
      }
      lastErr = e;
      log('分类 ' + cat + ' 当前无可选课程或暂未开放，已自动跳过并继续查询其余分类。', 'WARN', client.cfg && client.cfg.account);
    }
  }
  if (!succeeded && lastErr) throw lastErr;
  return dedupeCourses(all);
}

function resolveMode(command, flags) {
  if (flags['--watch'] && (command !== 'run' || flags['--once'])) throw new Error('持续监测只能用于连续运行。');
  if (flags['--include-open'] && !flags['--watch']) throw new Error('首轮选课选项需要持续监测模式。');
  if (flags['--live'] && (flags['--dry'] || command !== 'run')) throw new Error('实跑参数与当前操作冲突，已取消。');
  return command === 'run' && !!flags['--live'];
}

async function execute(cfg, command, flags, multi, gate) {
  const say = (msg, level) => log(msg, level, cfg.account);
  const paths = profilePaths(cfg);
  cfg.gate = gate;
  cfg.watch = !!flags['--watch'];
  cfg.includeOpen = !!flags['--include-open'];
  cfg.liveAuthorized = resolveMode(command, flags);
  cfg.dryRun = !cfg.liveAuthorized;
  if (command === 'run' && !normalizeTargets(cfg.targets).length) throw new StopError('尚未设置有效课程，请先在菜单 3 配置。');
  fs.mkdirSync(paths.dir, {recursive:true});
  const release = acquire(paths.lock);
  try {
    const allowLogin = !multi && !flags['--no-auto-login'];
    const login = async () => {
      const { tpl, state } = await captureSession(cfg, say);
      return new JwxtClient(cfg, tpl, state);
    };
    if (cfg.liveAuthorized && cfg.startAt) {
      const start = parseStart(cfg.startAt);
      if (!Number.isFinite(start) || start <= Date.now()) throw new StopError('定时时间无效或已过期，请更新或清除定时。');
      say('等待至本机时间 ' + cfg.startAt + '，请保持程序运行。');
      while (start > Date.now()) await sleep(Math.min(start - Date.now(), 30000));
    }
    if (cfg.liveAuthorized && cfg.stopAt) {
      const stop = parseStart(cfg.stopAt);
      if (!Number.isFinite(stop) || stop <= Date.now()) throw new StopError('定时结束时间无效或已过期，请更新或清除。');
      cfg.stopAtMs = stop;
    }
    const session = command === 'login' ? null : readPrivate(paths.session);
    let client;
    if (session?.tpl?.query?.pairs?.length && session?.state?.cookies?.length) {
      client = new JwxtClient(cfg, session.tpl, session.state);
    } else if (command === 'login' || allowLogin) {
      client = await login();
    } else throw new StopError('请先单独登录该账号并打开已选课程。');
    if (command === 'login') {
      await client.query(categories(cfg, client.tpl)[0]);
      if (client.tpl.choosed) await client.choosed();
      say('查询测试通过。' + (client.tpl.choosed ? '已选课表可读取。' : '未获得已选课表，暂不可实跑。'));
      return true;
    }
    if (command === 'list') {
      let courses;
      try { courses = await query(client); }
      catch (e) {
        if (!(e instanceof SessionExpiredError) || !allowLogin) throw e;
        courses = await query(await login());
      }
      savePrivate(paths.list, courses);
      say('共 ' + courses.length + ' 条记录，已加密保存。');
      courses.slice(0, flags['--all'] ? courses.length : 200).forEach((c,i) => say(courseLine(c,i+1)));
      return true;
    }
    if ((!cfg.watch || cfg.liveAuthorized) && !client.tpl.submit) say('未捕获真实提交模板，参数仅根据查询和页面信息构造，实际兼容性未知。', 'WARN');
    let pending = readPrivate(paths.pending);
    const journal = {
      get: () => pending,
      set: row => {
        if (pending) throw new StopError('有未处理的提交记录。');
        savePrivate(paths.pending, row);
        pending = row;
      },
      clear: () => { fs.rmSync(paths.pending); pending = null; }
    };
    let ok;
    try {
      ok = await run({ cfg, client, query, journal, log: say, once: !!flags['--once'],
        renew: allowLogin ? async () => {
          say('会话过期，请在浏览器重新完成本人统一认证。', 'WARN');
          return login();
        } : null });
    } catch (e) {
      if (e instanceof ScheduledEndError) {
        say('已到达定时结束时间（' + (cfg.stopAt || '') + '），自动停止。', 'INFO');
        return false;
      }
      throw e;
    }
    say(ok ? (cfg.watch && cfg.dryRun ? '目标已在课表中，结束只读监测。' : cfg.dryRun ? '预检完成，未提交。' : '所有目标已确认或按互斥组跳过。') : '本轮尚有未确认目标。', ok ? 'OK' : 'WARN');
    return ok;
  } finally { release(); }
}

function batchGate(base, watch, wait = sleep, onSlot = null) {
  const gap = watch ? (base.watchRequestGapMs ?? base.requestGapMs) : base.requestGapMs;
  const limit = watch ? (base.watchMaxRequests ?? base.maxRequests) : base.maxRequests;
  return createGate(Math.max(1000, Math.min(60000, Number(gap) || 1500)),
    Math.min(watch ? 900 : 1000, Math.max(1, Math.floor(Number(limit) || 300))),
    wait, watch ? 900000 : 0, onSlot);
}

function runFlags(command, flags) {
  const live = resolveMode(command, flags);
  if (live && !flags['--once'] && !flags['--watch']) {
    return { ...flags, '--watch': true, '--include-open': true };
  }
  return flags;
}

async function main(args) {
  let command = args.length && !args[0].startsWith('-') ? args.shift() : 'run';
  if (command === 'start') command = 'run';
  const {flags: parsed, opts} = parseCli(args);
  const flags = runFlags(command, parsed);
  if (command === 'help' || flags['--help'] || flags['-h']) return printHelp();
  if (command === 'ui') {
    const { startUiServer } = require('./lib/server');
    await startUiServer({
      launcher: !!flags['--launcher'],
      openBrowser: !flags['--no-open'] && !flags['--launcher']
    });
    return;
  }
  if (['menu','config'].includes(command)) return interactiveMenu();
  if (!['check','confirm','login','list','run'].includes(command)) throw new Error('未知操作，请使用 help。');
  if (command === 'check' || command === 'confirm') {
    flags['--dry'] = flags['--once'] = true;
    command = 'run';
  }
  const base = loadConfig('');
  const multi = !!(flags['--all-accounts'] || opts.accounts.length || (command !== 'list' && flags['--all']));
  if (multi && opts.account) throw new Error('单账号和批量账号选项不能同时使用。');
  const names = multi ? (opts.accounts.length ? opts.accounts : accountNames(base)) : [opts.account];
  if (!names.length) throw new Error('请先添加账号。');
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length) throw new Error('账号名称重复。');
  const configs = names.map(name => loadConfig(name));
  if (flags['--live'] && configs.some(c => !normalizeTargets(c.targets).length ||
      (c.startAt && !(parseStart(c.startAt) > Date.now())))) throw new StopError('请核对每个账号的目标课程和定时设置，实跑未启动。');
  const start = async cfg => {
    try {
      const gate = batchGate(cfg, !!flags['--watch']);
      if (!await execute(cfg, command, flags, multi, gate)) process.exitCode = 1;
    } catch (e) {
      log(e instanceof SessionExpiredError ? '会话过期，请单独登录。' : e.message, 'ERR', cfg.account);
      process.exitCode = e.code === 'STAGE_CLOSED' ? 3 : (e instanceof SessionExpiredError ? 2 : 1);
    }
  };
  if (command === 'run') await Promise.all(configs.map(start));
  else for (const cfg of configs) await start(cfg);
  if (command === 'run' && process.stdout.isTTY && base.notify !== false) process.stdout.write('\x07');
}

if (require.main === module) {
  process.on('exit', releaseAll);
  for (const signal of ['SIGINT','SIGTERM','SIGBREAK']) {
    process.once(signal, () => process.exit(130));
  }
  main(process.argv.slice(2)).catch(e => {
    log(e.message, 'ERR');
    process.exitCode = 1;
  });
}
module.exports = { runFlags, batchGate, parseStart, resolveMode, parseCli, loadConfig, query, categories, dedupeCourses, courseLine };
