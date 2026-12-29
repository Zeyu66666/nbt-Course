'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { normalizeTargets, teacherText, targetLabel, getPair } = require('./params');
const { JwxtClient, SessionExpiredError, StopError, NoClassError, RateLimitError, TransientReadError, RejectedError, DEFAULT_ORIGIN } = require('./http');
const { captureSession, profilePaths } = require('./capture');
const { acquire, readPrivate, savePrivate, releaseAll } = require('./local');
const { run, createGate, sleep, UserStoppedError, ScheduledEndError } = require('./runner');
const { seats } = require('./seats');
const defaultConfigApi = require('./config');

const MAX_BODY_BYTES = 256 * 1024;
const MAX_LOGS = 260;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png'
};

function categoriesFor(cfg, tpl, forPicker = false) {
  const v = cfg.kklxdm;
  if (Array.isArray(v)) {
    const arr = v.map(x => String(x).trim()).filter(Boolean);
    if (arr.length) return arr;
  } else if (v !== undefined && v !== null && String(v).trim() !== '') {
    const arr = String(v).split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
    if (arr.length) return arr;
  }
  if (tpl && Array.isArray(tpl.tabs) && tpl.tabs.length) {
    if (!forPicker) {
      const targets = normalizeTargets(cfg.targets);
      if (targets.length && targets.every(t => t.kklxdm && t.kklxdm.length)) {
        const needed = new Set();
        targets.forEach(t => t.kklxdm.forEach(k => needed.add(String(k))));
        const matched = tpl.tabs
          .filter(tab => needed.has(String(tab.kklxdm)) || needed.has(String(tab.id)))
          .map(tab => tab.id || tab.kklxdm);
        if (matched.length) return matched;
      }
    }
    return tpl.tabs.map(tab => tab.id || tab.kklxdm).filter(Boolean);
  }
  let tplVal = tpl.query && tpl.query.pairs ? getPair(tpl.query.pairs, 'kklxdm') : '';
  if (!tplVal && tpl.pageFields) tplVal = tpl.pageFields.kklxdm;
  return [tplVal ? String(tplVal) : ''];
}

function dedupeCourses(list) {
  const seen = {};
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const key = JSON.stringify([c.kch_id, c.kch, c.jxb_id, c.xkxnm, c.xkxqm, c.kklxdm, c._tabId || '']);
    if (seen[key]) continue;
    seen[key] = true;
    out.push(c);
  }
  return out;
}

async function queryCourses(client, forPicker = false, onSkip = null) {
  const all = [];
  const cats = categoriesFor(client.cfg, client.tpl, forPicker);
  if (!cats.length) throw new StopError('课程类别为空。');
  let succeeded = 0;
  let lastErr = null;
  const { byId, byCode } = tabNameLookup(client.tpl);
  for (const cat of cats) {
    try {
      all.push(...(await client.queryAll(cat)).list);
      succeeded++;
    } catch (e) {
      // Account-wide fatal/transient errors must always propagate.
      if (cats.length <= 1 || e instanceof SessionExpiredError || e instanceof RateLimitError || e instanceof TransientReadError) {
        throw e;
      }
      lastErr = e;
      const label = byId.get(String(cat)) || byCode.get(String(cat).split(':')[0]) || ('分类 ' + cat);
      if (typeof onSkip === 'function') onSkip(label, e.message || '当前无可选课程或暂未开放');
    }
  }
  if (!succeeded && lastErr) throw lastErr;
  return dedupeCourses(all);
}

function tabNameLookup(tpl) {
  const byId = new Map();
  const byCode = new Map();
  if (tpl && Array.isArray(tpl.tabs)) {
    for (const t of tpl.tabs) {
      if (t.id && t.name) byId.set(String(t.id), String(t.name));
      if (t.kklxdm && t.name && !byCode.has(String(t.kklxdm))) byCode.set(String(t.kklxdm), String(t.name));
    }
  }
  if (tpl && tpl.pageFields) {
    const code = String(tpl.pageFields.kklxdm || tpl.pageFields.firstKklxdm || '');
    const name = String(tpl.pageFields.kklxmc || tpl.pageFields.firstKklxmc || '');
    if (code && name && !byCode.has(code)) byCode.set(code, name);
  }
  return { byId, byCode };
}

function makeCourseGroupKey(c) {
  return [
    String(c.kch_id || c.kch || ''),
    String(c._tabId || ''),
    String(c.kklxdm || ''),
    String(c.xkxnm || ''),
    String(c.xkxqm || ''),
    String(c.xkkz_id || ''),
    String(c.cxbj || ''),
    String(c.fxbj || '')
  ].join('|');
}

function groupCourseSummaries(courses, tpl = null) {
  const { byId, byCode } = tabNameLookup(tpl);
  const groups = new Map();
  for (let i = 0; i < courses.length; i++) {
    const c = courses[i];
    const gKey = makeCourseGroupKey(c);
    let g = groups.get(gKey);
    if (!g) {
      g = {
        key: gKey,
        representative: c,
        rowsByJxb: new Map(),
        jxbmcSet: new Set(),
        teacherSet: new Set(),
        timeSet: new Set(),
        count: 0
      };
      groups.set(gKey, g);
    }
    g.count++;
    if (c.jxb_id) g.rowsByJxb.set(String(c.jxb_id).toUpperCase(), c);
    if (c.jxbmc) g.jxbmcSet.add(String(c.jxbmc));
    const t = teacherText(c);
    if (t) g.teacherSet.add(t);
    if (c.sksj) g.timeSet.add(String(c.sksj));
  }

  const summaries = [];
  const map = new Map();
  for (const g of groups.values()) {
    const c = g.representative;
    const jxbmcList = [...g.jxbmcSet].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
    const kklxdm = c.kklxdm !== undefined && c.kklxdm !== null ? String(c.kklxdm) : '';
    const tabId = String(c._tabId || '');
    const kklxmc = String(c._kklxmc || (tabId && byId.get(tabId)) || (kklxdm && byCode.get(kklxdm)) || (kklxdm ? ('分类 ' + kklxdm) : ''));
    const summary = {
      key: g.key,
      kch: String(c.kch || c.kch_id || ''),
      kch_id: String(c.kch_id || c.kch || ''),
      kcmc: String(c.kcmc || ''),
      jxb_id: g.count === 1 ? String(c.jxb_id || '') : '',
      jxbmc: jxbmcList.length === 1 ? jxbmcList[0] : '',
      jxbmcList,
      sectionCount: g.count,
      teacher: [...g.teacherSet].join('、'),
      sksj: g.timeSet.size === 1 ? [...g.timeSet][0] : '',
      jxdd: String(c.jxdd || ''),
      xf: c.xf !== undefined && c.xf !== null ? String(c.xf) : '',
      kklxdm,
      kklxmc,
      tabId,
      xkxnm: c.xkxnm !== undefined && c.xkxnm !== null ? String(c.xkxnm) : '',
      xkxqm: c.xkxqm !== undefined && c.xkxqm !== null ? String(c.xkxqm) : '',
      seats: seats(c)
    };
    summaries.push(summary);
    map.set(g.key, g);
  }
  return { summaries, map };
}

function formatSectionDetail(course, d, fallbackRow, tpl = null) {
  const seatInfo = seats(d);
  const restriction = [d.xkztmc, d.bkxyy, d.tips].filter(Boolean).join(' ').trim();
  const base = fallbackRow || course;
  const { byId, byCode } = tabNameLookup(tpl);
  const kklxdm = String(d.kklxdm || base.kklxdm || '');
  const tabId = String(base._tabId || course._tabId || '');
  const kklxmc = String(base._kklxmc || course._kklxmc || (tabId && byId.get(tabId)) || (kklxdm && byCode.get(kklxdm)) || '');
  return {
    kch: String(d.kch || base.kch || base.kch_id || ''),
    kcmc: String(d.kcmc || base.kcmc || ''),
    jxb_id: String(d.jxb_id || ''),
    jxbmc: String(d.jxbmc || base.jxbmc || ''),
    teacher: teacherText(d) || teacherText(base) || '',
    sksj: String(d.sksj || base.sksj || ''),
    jxdd: String(d.jxdd || base.jxdd || ''),
    njdm_id: String(d.njdm_id || base.njdm_id || ''),
    kklxdm,
    kklxmc,
    seats: seatInfo,
    sfkx: d.sfkx !== undefined && d.sfkx !== null ? String(d.sfkx) : '',
    restriction
  };
}

function badRequest(msg) {
  return Object.assign(new Error(msg), { statusCode: 400 });
}

function sanitizeTargetInput(input) {
  if (!input || typeof input !== 'object') throw badRequest('目标格式不正确。');
  const out = {};
  const strFields = [
    ['kch', 'kch'],
    ['jxb', 'jxb'],
    ['kw', 'kw'],
    ['jxbmc', 'jxbmc'],
    ['teacher', 'teacher'],
    ['njdm_id', 'njdm_id'],
    ['kklxdm', 'kklxdm'],
    ['kklxmc', 'kklxmc'],
    ['group', 'group']
  ];
  for (const [key, targetKey] of strFields) {
    const val = input[key];
    if (val === undefined || val === null) continue;
    const text = String(val).trim();
    if (text) out[targetKey] = text;
  }
  if (input.priority !== undefined && input.priority !== null && String(input.priority).trim() !== '') {
    const p = Number(input.priority);
    if (!Number.isFinite(p) || p < -99 || p > 999) throw badRequest('优先级请输入 -99 到 999 之间的数字。');
    if (p !== 0) out.priority = Math.round(p);
  }
  const normalized = normalizeTargets([out]);
  if (!normalized.length) throw badRequest('请至少填写课程号、课程名关键词、教学班 ID、教学班名称或教师中的一项。');
  if (out.group && !normalized[0].kch.length && !normalized[0].jxb.length) {
    throw badRequest('设置互斥组时，必须填写课程号或教学班 ID。');
  }
  return out;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求 JSON 格式无效'), { statusCode: 400 }));
      }
    });
    req.on('error', err => reject(err));
  });
}

function findDesktopBrowser(customPath) {
  const candidates = [
    customPath,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);
  for (const exe of candidates) {
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function openDesktopWindow(url, _dataDir, browserPath) {
  const exe = findDesktopBrowser(browserPath);
  if (exe) {
    const child = spawn(exe, [
      '--app=' + url,
      '--window-size=1180,780',
      '--no-first-run',
      '--no-default-browser-check'
    ], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return { mode: 'app', exe };
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { mode: 'default', exe: 'cmd' };
  }
  return { mode: 'manual', exe: '' };
}

function createUiServer(options = {}) {
  const cfgApi = options.configApi || defaultConfigApi;
  const uiDir = options.uiDir || path.join(cfgApi.APP_DIR, 'ui');
  const captureFn = options.captureSessionFn || captureSession;
  const createClientFn = options.createClientFn || ((cfg, tpl, state) => new JwxtClient(cfg, tpl, state));
  const queryFn = options.queryFn || queryCourses;
  const token = options.token || crypto.randomBytes(32).toString('hex');
  const autoShutdownOnIdle = !!options.autoShutdownOnIdle;
  const idleShutdownMs = Math.max(1500, Number(options.idleShutdownMs) || 8000);
  const pkgVersion = (() => {
    try { return require(path.join(cfgApi.APP_DIR, 'package.json')).version || '1.0.0'; }
    catch { return '1.0.0'; }
  })();

  const sseClients = new Set();
  const tasks = new Map();
  const activeRuns = new Map();
  const courseMaps = new Map();
  const logs = [];
  const logSeqRef = { v: 0 };
  let idleTimer = null;
  let orphanTimer = null;
  let everConnected = false;
  let boundPort = 0;
  let shuttingDown = false;
  let instanceFile = '';

  function ensureDefaultAccount() {
    let raw;
    try { raw = cfgApi.loadRawConfig(); } catch { return; }
    const names = cfgApi.knownAccounts(raw);
    if (!names.length) {
      raw.accounts.me = {};
      try { cfgApi.saveRawConfig(raw); } catch { /* ignore */ }
    }
  }

  function getOrCreateTask(acc) {
    if (!tasks.has(acc)) {
      tasks.set(acc, {
        account: acc,
        status: 'idle',
        mode: '',
        startedAt: 0,
        updatedAt: 0,
        cycle: 0,
        lastCycleAt: 0,
        catalogCount: 0,
        startAt: '',
        startAtMs: 0,
        stopAt: '',
        stopAtMs: 0,
        backoffReason: '',
        backoffUntil: 0,
        quota: null,
        targetStates: {},
        message: '',
        error: ''
      });
    }
    return tasks.get(acc);
  }

  function hasActiveRuns() {
    return activeRuns.size > 0;
  }

  function broadcast(eventName, payload) {
    if (!sseClients.size) return;
    const frame = 'event: ' + eventName + '\ndata: ' + JSON.stringify(payload) + '\n\n';
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  }

  function pushLog(msg, level = 'INFO', account = '', keyEvent = false) {
    const text = cfgApi.sanitizeLogText(msg);
    const entry = {
      id: ++logSeqRef.v,
      at: Date.now(),
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      level,
      account: account || '',
      text,
      key: !!(keyEvent || level === 'OK' || level === 'ERR' || level === 'WARN')
    };
    logs.push(entry);
    if (logs.length > MAX_LOGS) logs.shift();
    broadcast('log', entry);
    return entry;
  }

  function emitTask(acc) {
    broadcast('task', getOrCreateTask(acc));
  }

  function emitStateChange() {
    broadcast('state_dirty', { at: Date.now() });
  }

  function buildStateSnapshot() {
    ensureDefaultAccount();
    const raw = cfgApi.loadRawConfig();
    const names = cfgApi.knownAccounts(raw);
    const accounts = names.map(name => cfgApi.inspectAccount(raw, name));
    const taskObj = {};
    for (const name of names) taskObj[name] = getOrCreateTask(name);
    return {
      version: pkgVersion,
      origin: DEFAULT_ORIGIN,
      dataDir: cfgApi.DATA_DIR,
      configFile: cfgApi.CONFIG_FILE,
      hasActiveRuns: hasActiveRuns(),
      accounts,
      tasks: taskObj,
      logs: logs.slice(-160)
    };
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (orphanTimer) {
      clearTimeout(orphanTimer);
      orphanTimer = null;
    }
  }

  function scheduleIdleShutdownIfNeeded() {
    if (!autoShutdownOnIdle || !everConnected || sseClients.size > 0 || hasActiveRuns() || shuttingDown) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (sseClients.size === 0 && !hasActiveRuns()) {
        closeServer().catch(() => {});
      }
    }, idleShutdownMs);
    idleTimer.unref();
  }

  function makeGate(cfg, watch, onSlot) {
    const gap = watch ? (cfg.watchRequestGapMs ?? cfg.requestGapMs) : cfg.requestGapMs;
    const limit = watch ? (cfg.watchMaxRequests ?? cfg.maxRequests) : cfg.maxRequests;
    return createGate(
      Math.max(1000, Math.min(60000, Number(gap) || 1500)),
      Math.min(watch ? 900 : 1000, Math.max(1, Math.floor(Number(limit) || 300))),
      sleep,
      watch ? 900000 : 0,
      onSlot
    );
  }

  function startLoginTask(acc) {
    if (activeRuns.has(acc)) throw Object.assign(new Error('该账号当前已有运行中的任务。'), { statusCode: 409 });
    const cfg = cfgApi.loadConfig(acc);
    const paths = profilePaths(cfg);
    fs.mkdirSync(paths.dir, { recursive: true });
    const release = acquire(paths.lock);
    const task = getOrCreateTask(acc);
    Object.assign(task, {
      status: 'logging_in',
      mode: 'login',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      message: '正在打开浏览器，请完成统一认证并打开已选课程…',
      error: '',
      backoffReason: '',
      backoffUntil: 0
    });
    const controller = new AbortController();
    const say = (msg, level = 'INFO') => pushLog(msg, level, acc, true);
    emitTask(acc);
    emitStateChange();

    const promise = (async () => {
      try {
        const session = await captureFn(cfg, say);
        fs.rmSync(paths.list, { force: true });
        cfgApi.invalidatePrivateCache(paths.session);
        cfgApi.invalidatePrivateCache(paths.list);
        courseMaps.delete(acc);
        const client = createClientFn(cfg, session.tpl, session.state);
        try {
          const cats = categoriesFor(cfg, session.tpl);
          if (cats.length) await client.query(cats[0]);
          if (session.tpl.choosed) await client.choosed();
          say('登录校验通过。' + (session.tpl.choosed ? '已选课表可正常读取。' : '未捕获已选课表，暂不可自动选课。'), session.tpl.choosed ? 'OK' : 'WARN');
        } catch (verifyErr) {
          say('会话已保存，但即时验证遇到提示：' + verifyErr.message, 'WARN');
        }
        Object.assign(task, {
          status: 'done',
          updatedAt: Date.now(),
          message: session.tpl.choosed ? '登录成功，已选课表已就绪' : '登录完成，但未捕获已选课表（请重新登录并点开已选课程）',
          error: ''
        });
      } catch (e) {
        const msg = e.message || '登录失败';
        say(msg, 'ERR');
        Object.assign(task, {
          status: 'error',
          updatedAt: Date.now(),
          message: msg,
          error: msg
        });
      } finally {
        release();
        activeRuns.delete(acc);
        cfgApi.invalidatePrivateCache(paths.session);
        emitTask(acc);
        emitStateChange();
        scheduleIdleShutdownIfNeeded();
      }
    })();

    activeRuns.set(acc, { controller, promise });
    return task;
  }

  function startRunTask(acc, { live = false, once = false, multi = false } = {}) {
    if (activeRuns.has(acc)) throw Object.assign(new Error('该账号当前已有运行中的任务。'), { statusCode: 409 });
    const cfg = cfgApi.loadConfig(acc);
    const normalized = normalizeTargets(cfg.targets);
    if (!normalized.length) throw Object.assign(new Error('请先为账号 ' + acc + ' 添加至少一门目标课程。'), { statusCode: 400 });

    const paths = profilePaths(cfg);
    let session;
    try {
      session = readPrivate(paths.session);
    } catch {
      throw Object.assign(new Error('账号 ' + acc + ' 的本地加密会话已损坏或非本机创建，请重新登录。'), { statusCode: 400 });
    }
    if (!(session?.tpl?.query?.pairs?.length && session?.state?.cookies?.length)) {
      throw Object.assign(new Error('账号 ' + acc + ' 尚未登录，请先点击登录教务。'), { statusCode: 400 });
    }
    if (live && !(session.tpl.choosed && Array.isArray(session.tpl.choosed.pairs))) {
      throw Object.assign(new Error('账号 ' + acc + ' 尚未捕获已选课表，禁止自动选课。请重新登录并在选课页打开“已选课程”。'), { statusCode: 400 });
    }
    let startAtMs = 0;
    if (live && cfg.startAt) {
      startAtMs = cfgApi.parseStart(cfg.startAt);
      if (!Number.isFinite(startAtMs) || startAtMs <= Date.now()) {
        throw Object.assign(new Error('账号 ' + acc + ' 的定时开始时间无效或已过期，请修改或取消定时。'), { statusCode: 400 });
      }
    }
    let stopAtMs = 0;
    if (live && cfg.stopAt) {
      stopAtMs = cfgApi.parseStart(cfg.stopAt);
      if (!Number.isFinite(stopAtMs) || stopAtMs <= Date.now()) {
        throw Object.assign(new Error('账号 ' + acc + ' 的定时结束时间无效或已过期，请修改或取消定时结束。'), { statusCode: 400 });
      }
      if (startAtMs && stopAtMs <= startAtMs) {
        throw Object.assign(new Error('账号 ' + acc + ' 的定时结束时间必须晚于定时开始时间。'), { statusCode: 400 });
      }
    }

    fs.mkdirSync(paths.dir, { recursive: true });
    const release = acquire(paths.lock);
    const controller = new AbortController();
    const watch = live && !once;
    cfg.watch = watch;
    cfg.includeOpen = watch;
    cfg.liveAuthorized = !!live;
    cfg.dryRun = !live;
    cfg.signal = controller.signal;
    cfg.stopAtMs = stopAtMs || 0;

    const task = getOrCreateTask(acc);
    Object.assign(task, {
      status: startAtMs ? 'waiting_start' : (live ? 'running' : 'checking'),
      mode: live ? 'live' : 'check',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      cycle: 0,
      lastCycleAt: 0,
      catalogCount: 0,
      startAt: startAtMs ? cfg.startAt : '',
      startAtMs: startAtMs || 0,
      stopAt: stopAtMs ? cfg.stopAt : '',
      stopAtMs: stopAtMs || 0,
      backoffReason: '',
      backoffUntil: 0,
      quota: null,
      targetStates: {},
      message: startAtMs ? ('等待定时启动：' + cfg.startAt) : (live ? '持续监测余量中…' : '正在只读核对目标课程…'),
      error: ''
    });

    cfg.gate = makeGate(cfg, watch, q => {
      task.quota = q;
      task.updatedAt = Date.now();
      emitTask(acc);
    });

    const say = (msg, level = 'INFO') => pushLog(msg, level, acc, level !== 'INFO' || /回流|扩容|可用名额|提交|确认|等待至/.test(msg));
    emitTask(acc);
    emitStateChange();

    const promise = (async () => {
      try {
        if (startAtMs) {
          say('等待至本机时间 ' + cfg.startAt + ' 自动启动，请保持程序运行。');
          while (startAtMs > Date.now()) {
            await sleep(Math.min(startAtMs - Date.now(), 30000), controller.signal);
          }
          task.status = 'running';
          task.startAtMs = 0;
          task.message = '已到定时时间，开始监测余量…';
          task.updatedAt = Date.now();
          emitTask(acc);
        }

        let freshSession = session;
        try { freshSession = readPrivate(paths.session) || session; } catch { /* keep verified session */ }
        const client = createClientFn(cfg, freshSession.tpl, freshSession.state);
        if (live && !client.tpl.submit) {
          say('未捕获真实提交模板，参数按查询与页面字段构造。', 'WARN');
        }

        let pending = null;
        try {
          pending = readPrivate(paths.pending);
        } catch {
          throw new StopError('待核对记录文件损坏，请先到官方课表确认并手动清理后再试。');
        }
        const journal = {
          get: () => pending,
          set: row => {
            if (pending) throw new StopError('有未处理的待核对提交记录。');
            savePrivate(paths.pending, row);
            cfgApi.invalidatePrivateCache(paths.pending);
            pending = row;
            emitStateChange();
          },
          clear: () => {
            fs.rmSync(paths.pending, { force: true });
            cfgApi.invalidatePrivateCache(paths.pending);
            pending = null;
            emitStateChange();
          }
        };

        const onEvent = evt => {
          task.updatedAt = Date.now();
          if (evt.type === 'round') {
            task.cycle = evt.cycle;
            task.catalogCount = evt.catalogCount;
            task.lastCycleAt = evt.at;
            if (task.status === 'backing_off') {
              task.status = live ? 'running' : 'checking';
              task.backoffReason = '';
              task.backoffUntil = 0;
            }
            task.message = live ? ('第 ' + evt.cycle + ' 轮监测中（课表 ' + evt.catalogCount + ' 门）') : ('正在核对（课表 ' + evt.catalogCount + ' 门）');
          } else if (evt.type === 'target') {
            task.targetStates[evt.number] = {
              status: evt.status,
              courseName: evt.courseName || '',
              kch: evt.kch || '',
              jxbId: evt.jxbId || '',
              jxbmc: evt.jxbmc || '',
              teacher: evt.teacher || '',
              time: evt.time || '',
              seats: evt.seats || null,
              event: evt.event || '',
              note: evt.note || '',
              updatedAt: Date.now()
            };
          } else if (evt.type === 'backoff') {
            if (evt.delayMs > 0) {
              task.status = 'backing_off';
              task.backoffReason = evt.reason;
              task.backoffUntil = evt.resumeAt;
              task.message = evt.reason === 'rate_limit'
                ? '触发学校限流，自动退避等待恢复…'
                : '暂时异常，自动退避等待恢复…';
            } else {
              task.status = live ? 'running' : 'checking';
              task.backoffReason = '';
              task.backoffUntil = 0;
            }
          } else if (evt.type === 'renew') {
            task.message = evt.message || '会话已过期，等待重新登录';
          }
          emitTask(acc);
        };

        const ok = await run({
          cfg,
          client,
          query: c => queryFn(c, false, (label, reason) => say('分类「' + label + '」暂无可选字段或暂未开放，已自动跳过并继续其余分类（' + reason + '）。', 'WARN')),
          journal,
          log: say,
          once: !!once,
          signal: controller.signal,
          onEvent,
          renew: !multi ? async () => {
            say('登录会话已过期，正在打开浏览器，请重新完成本人统一认证。', 'WARN');
            const refreshed = await captureFn(cfg, say);
            cfgApi.invalidatePrivateCache(paths.session);
            emitStateChange();
            return createClientFn(cfg, refreshed.tpl, refreshed.state);
          } : null
        });

        const doneMsg = ok
          ? (live ? '所有目标已由官方课表确认（或按互斥组跳过）' : '预检完成，所有目标均已匹配就绪（未提交）')
          : (live ? '本轮尚有未确认目标' : '预检完成，部分目标暂未找到或暂缺已选课表（未提交）');
        say(doneMsg, ok ? 'OK' : 'WARN');
        Object.assign(task, {
          status: 'done',
          updatedAt: Date.now(),
          backoffReason: '',
          backoffUntil: 0,
          message: doneMsg,
          error: ''
        });
      } catch (e) {
        if (e instanceof UserStoppedError) {
          say('已手动停止任务。', 'WARN');
          Object.assign(task, {
            status: 'stopped',
            updatedAt: Date.now(),
            backoffReason: '',
            backoffUntil: 0,
            startAtMs: 0,
            stopAtMs: 0,
            message: '已手动停止',
            error: ''
          });
        } else if (e instanceof ScheduledEndError) {
          const endMsg = '已到达定时结束时间（' + (cfg.stopAt || '') + '），自动停止。';
          say(endMsg, 'INFO');
          Object.assign(task, {
            status: 'stopped',
            updatedAt: Date.now(),
            backoffReason: '',
            backoffUntil: 0,
            startAtMs: 0,
            stopAtMs: 0,
            message: endMsg,
            error: ''
          });
        } else {
          const msg = e instanceof SessionExpiredError ? '登录会话已失效，请重新登录。' : (e.message || '运行异常停止');
          say(msg, 'ERR');
          Object.assign(task, {
            status: 'error',
            updatedAt: Date.now(),
            backoffReason: '',
            backoffUntil: 0,
            startAtMs: 0,
            stopAtMs: 0,
            message: msg,
            error: msg
          });
        }
      } finally {
        release();
        activeRuns.delete(acc);
        cfgApi.invalidatePrivateCache(paths.pending);
        emitTask(acc);
        emitStateChange();
        scheduleIdleShutdownIfNeeded();
      }
    })();

    activeRuns.set(acc, { controller, promise });
    return task;
  }

  function stopAccountTask(acc) {
    const entry = activeRuns.get(acc);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  }

  function isValidHost(req) {
    const host = String(req.headers.host || '').toLowerCase();
    return host === '127.0.0.1:' + boundPort || host === 'localhost:' + boundPort;
  }

  function isValidOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const allowed = ['http://127.0.0.1:' + boundPort, 'http://localhost:' + boundPort];
    return allowed.includes(String(origin).toLowerCase());
  }

  function isAuthorizedApi(req, urlObj) {
    const headerToken = String(req.headers['x-jwxt-token'] || '');
    if (headerToken && headerToken === token) return true;
    if (req.method === 'GET' && urlObj.pathname === '/api/events') {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies.jwxt_session === token) return true;
      if (urlObj.searchParams.get('token') === token) return true;
    }
    return false;
  }

  function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(body);
  }

  function serveStaticUi(req, res, urlObj) {
    const relPath = urlObj.pathname === '/' ? 'index.html' : urlObj.pathname.replace(/^\/+/, '');
    if (relPath.includes('..') || relPath.includes('\\')) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    const fullPath = path.join(uiDir, relPath);
    if (!fullPath.startsWith(uiDir) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    if (relPath === 'index.html') {
      const cookies = parseCookies(req.headers.cookie);
      const qToken = urlObj.searchParams.get('token') || '';
      if (qToken !== token && cookies.jwxt_session !== token) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('未授权访问：请通过程序主入口启动界面。');
      }
      const html = fs.readFileSync(fullPath, 'utf8')
        .replace('/*__JWXT_TOKEN_VALUE__*/""', JSON.stringify(token));
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'"
      };
      if (qToken === token) {
        headers['Set-Cookie'] = 'jwxt_session=' + token + '; HttpOnly; SameSite=Strict; Path=/';
      }
      res.writeHead(200, headers);
      return res.end(html);
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(fullPath).pipe(res);
  }

  async function handleApi(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const method = req.method;

    if (method !== 'GET' && !isValidOrigin(req)) {
      return sendJson(res, 403, { error: '跨站请求已拦截。' });
    }
    if (!isAuthorizedApi(req, urlObj)) {
      return sendJson(res, 403, { error: '会话鉴权失败，请重新从主程序打开界面。' });
    }

    if (method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, buildStateSnapshot());
    }

    if (method === 'GET' && pathname === '/api/events') {
      const firstConnect = !everConnected;
      everConnected = true;
      clearIdleTimer();
      if (firstConnect && options.notifyConnected) {
        try { process.stdout.write('JWXT_UI_CONNECTED\n'); } catch { /* ignore */ }
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive'
      });
      res.write('event: connected\ndata: ' + JSON.stringify({ ok: true, at: Date.now() }) + '\n\n');
      sseClients.add(res);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(ping); sseClients.delete(res); }
      }, 20000);
      ping.unref();
      res._jwxtPing = ping;
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
        scheduleIdleShutdownIfNeeded();
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/accounts') {
      const body = await readJsonBody(req);
      const name = cfgApi.checkAccountName(String(body.name || '').trim());
      if (!name) return sendJson(res, 400, { error: '请输入账号备注名。' });
      const raw = cfgApi.loadRawConfig();
      const existing = cfgApi.knownAccounts(raw);
      if (existing.some(n => n.toLowerCase() === name.toLowerCase())) {
        return sendJson(res, 409, { error: '账号备注名已存在（不区分大小写）。' });
      }
      raw.accounts[name] = {};
      cfgApi.saveRawConfig(raw);
      emitStateChange();
      return sendJson(res, 201, { ok: true, name, state: buildStateSnapshot() });
    }

    if (method === 'POST' && pathname === '/api/start-all') {
      const body = await readJsonBody(req);
      if (body.confirmLive !== true) return sendJson(res, 400, { error: '请确认后启动自动选课。' });
      const raw = cfgApi.loadRawConfig();
      const requested = Array.isArray(body.accounts) && body.accounts.length
        ? body.accounts.map(a => cfgApi.checkAccountName(String(a)))
        : cfgApi.knownAccounts(raw);
      if (!requested.length) return sendJson(res, 400, { error: '当前没有可启动的账号。' });
      const problems = [];
      for (const acc of requested) {
        if (activeRuns.has(acc)) problems.push(acc + '：已在运行中');
        const info = cfgApi.inspectAccount(raw, acc);
        if (!info.targets.length) problems.push(acc + '：未设置目标课程');
        if (!info.loggedIn) problems.push(acc + '：尚未登录');
        else if (!info.hasChoosed) problems.push(acc + '：缺少已选课表，需重新登录');
        if (info.settings.startAt && !(cfgApi.parseStart(info.settings.startAt) > Date.now())) {
          problems.push(acc + '：定时开始时间已过期');
        }
        if (info.settings.stopAt) {
          const stopMs = cfgApi.parseStart(info.settings.stopAt);
          const startMs = info.settings.startAt ? cfgApi.parseStart(info.settings.startAt) : 0;
          if (!(stopMs > Date.now())) problems.push(acc + '：定时结束时间已过期');
          else if (startMs && stopMs <= startMs) problems.push(acc + '：定时结束早于开始时间');
        }
      }
      if (problems.length) return sendJson(res, 400, { error: '以下账号未就绪，未启动：\n' + problems.join('；') });
      for (const acc of requested) startRunTask(acc, { live: true, once: false, multi: requested.length > 1 });
      return sendJson(res, 200, { ok: true, started: requested });
    }

    if (method === 'POST' && pathname === '/api/stop-all') {
      const stopped = [];
      for (const acc of [...activeRuns.keys()]) {
        if (stopAccountTask(acc)) stopped.push(acc);
      }
      return sendJson(res, 200, { ok: true, stopped });
    }

    if (method === 'POST' && pathname === '/api/shutdown') {
      for (const acc of [...activeRuns.keys()]) stopAccountTask(acc);
      sendJson(res, 200, { ok: true });
      setTimeout(() => closeServer().catch(() => {}), 150).unref();
      return;
    }

    const m = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(.*))?$/);
    if (!m) return sendJson(res, 404, { error: '接口不存在。' });

    const acc = cfgApi.checkAccountName(decodeURIComponent(m[1]));
    const sub = m[2] || '';

    if (method === 'DELETE' && !sub) {
      if (activeRuns.has(acc)) return sendJson(res, 409, { error: '该账号正在运行任务，请先停止。' });
      const raw = cfgApi.loadRawConfig();
      const allAccs = cfgApi.knownAccounts(raw);
      if (allAccs.length <= 1) return sendJson(res, 400, { error: '至少需要保留一个本地账号。' });
      const info = cfgApi.inspectAccount(raw, acc);
      if (info.pending) return sendJson(res, 400, { error: '该账号有未处理的待核对记录，请先核对清除后再删除账号。' });
      delete raw.accounts[acc];
      cfgApi.saveRawConfig(raw);
      const profileDir = path.join(cfgApi.DATA_DIR, 'accounts', acc);
      if (fs.existsSync(profileDir)) {
        const paths = profilePaths({ profileDir });
        for (const f of [paths.session, paths.list]) {
          fs.rmSync(f, { force: true });
          cfgApi.invalidatePrivateCache(f);
        }
        try {
          const rest = fs.readdirSync(profileDir).filter(x => x !== '.tmp');
          if (!rest.length) fs.rmSync(profileDir, { recursive: true, force: true });
        } catch { /* ignore */ }
      }
      tasks.delete(acc);
      courseMaps.delete(acc);
      emitStateChange();
      return sendJson(res, 200, { ok: true, state: buildStateSnapshot() });
    }

    if (method === 'POST' && sub === 'targets') {
      if (activeRuns.has(acc)) return sendJson(res, 409, { error: '该账号正在运行任务，请先停止后再修改目标课程。' });
      const body = await readJsonBody(req);
      const clean = sanitizeTargetInput(body);
      const raw = cfgApi.loadRawConfig();
      if (!raw.accounts[acc]) raw.accounts[acc] = {};
      const list = cfgApi.cleanRawTargets(raw.accounts[acc].targets ?? raw.targets);
      list.push(clean);
      raw.accounts[acc].targets = list;
      cfgApi.saveRawConfig(raw);
      if (!activeRuns.has(acc) && tasks.has(acc)) tasks.get(acc).targetStates = {};
      pushLog('已添加目标：' + targetLabel(normalizeTargets([clean])[0]), 'OK', acc, true);
      emitStateChange();
      return sendJson(res, 201, { ok: true, targets: list, state: buildStateSnapshot() });
    }

    const targetIdxMatch = sub.match(/^targets\/(\d+)$/);
    if (targetIdxMatch && (method === 'PUT' || method === 'DELETE')) {
      if (activeRuns.has(acc)) return sendJson(res, 409, { error: '该账号正在运行任务，请先停止后再修改目标课程。' });
      const idx = parseInt(targetIdxMatch[1], 10);
      const raw = cfgApi.loadRawConfig();
      if (!raw.accounts[acc]) raw.accounts[acc] = {};
      const list = cfgApi.cleanRawTargets(raw.accounts[acc].targets ?? raw.targets);
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
        return sendJson(res, 404, { error: '目标序号不存在。' });
      }
      if (method === 'DELETE') {
        const removed = list.splice(idx, 1)[0];
        raw.accounts[acc].targets = list;
        cfgApi.saveRawConfig(raw);
        if (!activeRuns.has(acc) && tasks.has(acc)) tasks.get(acc).targetStates = {};
        pushLog('已删除目标：' + targetLabel(normalizeTargets([removed])[0]), 'INFO', acc, true);
      } else {
        const body = await readJsonBody(req);
        list[idx] = sanitizeTargetInput(body);
        raw.accounts[acc].targets = list;
        cfgApi.saveRawConfig(raw);
        if (!activeRuns.has(acc) && tasks.has(acc)) tasks.get(acc).targetStates = {};
        pushLog('已更新目标：' + targetLabel(normalizeTargets([list[idx]])[0]), 'INFO', acc, true);
      }
      emitStateChange();
      return sendJson(res, 200, { ok: true, targets: list, state: buildStateSnapshot() });
    }

    if (method === 'PUT' && sub === 'settings') {
      const body = await readJsonBody(req);
      const raw = cfgApi.loadRawConfig();
      if (!raw.accounts[acc]) raw.accounts[acc] = {};
      const ov = raw.accounts[acc];

      const numKeys = [
        ['watchIntervalMs', 1000, 3600000, '持续监测间隔'],
        ['cooldownMs', 1000, 3600000, '满员后最短等待'],
        ['noClassCooldownMs', 1000, 3600000, '无名额后等待'],
        ['watchRateLimitBackoffMs', 1000, 3600000, '触发限流首次退避'],
        ['watchHtmlBackoffMs', 1000, 3600000, '异常网页首次退避'],
        ['intervalMs', 1000, 3600000, '单次预检查询间隔'],
        ['errorCooldownMs', 1000, 3600000, '异常重试等待'],
        ['maxRunMs', 1000, 3600000, '预检最长运行时间']
      ];
      for (const [k, min, max, label] of numKeys) {
        if (body[k] === undefined) continue;
        const val = Number(body[k]);
        if (!Number.isFinite(val) || val < min || val > max) {
          return sendJson(res, 400, { error: label + ' 数值超出允许范围（' + (min / 1000) + '~' + (max / 1000) + ' 秒）。' });
        }
        ov[k] = Math.round(val);
      }
      if (body.effectiveWaitMs !== undefined) {
        const val = Number(body.effectiveWaitMs);
        if (!Number.isFinite(val) || val < 1000 || val > 3600000) {
          return sendJson(res, 400, { error: '满员等待时间需在 1 到 3600 秒之间。' });
        }
        ov.cooldownMs = Math.round(val);
        ov.noClassCooldownMs = Math.round(val);
      }
      const nextStartAt = body.startAt !== undefined
        ? String(body.startAt || '').trim()
        : String((ov.startAt !== undefined ? ov.startAt : raw.startAt) || '').trim();
      const nextStopAt = body.stopAt !== undefined
        ? String(body.stopAt || '').trim()
        : String((ov.stopAt !== undefined ? ov.stopAt : raw.stopAt) || '').trim();

      if (body.startAt !== undefined) {
        if (nextStartAt && !(cfgApi.parseStart(nextStartAt) > Date.now())) {
          return sendJson(res, 400, { error: '定时开始时间必须晚于当前本机时间。' });
        }
        ov.startAt = nextStartAt;
      }
      if (body.stopAt !== undefined) {
        if (nextStopAt && !(cfgApi.parseStart(nextStopAt) > Date.now())) {
          return sendJson(res, 400, { error: '定时结束时间必须晚于当前本机时间。' });
        }
        ov.stopAt = nextStopAt;
      }
      if (nextStartAt && nextStopAt) {
        const sMs = cfgApi.parseStart(nextStartAt);
        const eMs = cfgApi.parseStart(nextStopAt);
        if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs <= sMs) {
          return sendJson(res, 400, { error: '定时结束时间必须晚于定时开始时间。' });
        }
      }
      if (body.kklxdm !== undefined) {
        if (Array.isArray(body.kklxdm)) {
          const cleanArr = body.kklxdm.map(x => String(x || '').trim()).filter(Boolean);
          if (cleanArr.some(x => !/^[0-9A-Za-z:_-]+$/.test(x))) return sendJson(res, 400, { error: '选课分类格式无效。' });
          ov.kklxdm = cleanArr.length ? cleanArr : '';
        } else {
          const k = String(body.kklxdm || '').trim();
          if (k && !/^[0-9A-Za-z:_,\s-]+$/.test(k)) return sendJson(res, 400, { error: '课程类别格式无效。' });
          ov.kklxdm = k;
        }
      }
      if (body.gnmkdm !== undefined) {
        const g = String(body.gnmkdm || '').trim() || 'N253512';
        if (!/^[A-Za-z0-9_]{1,32}$/.test(g)) return sendJson(res, 400, { error: '功能模块代码格式无效。' });
        raw.gnmkdm = g;
      }
      if (body.browserPath !== undefined) {
        raw.browserPath = String(body.browserPath || '').trim();
      }
      if (body.notify !== undefined) {
        raw.notify = !!body.notify;
      }
      cfgApi.saveRawConfig(raw);
      emitStateChange();
      return sendJson(res, 200, { ok: true, state: buildStateSnapshot() });
    }

    if (method === 'POST' && sub === 'login') {
      const task = startLoginTask(acc);
      return sendJson(res, 202, { ok: true, task });
    }

    if (method === 'GET' && sub === 'courses') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      const searchQ = String(urlObj.searchParams.get('q') || '').trim().slice(0, 80);
      const cfg = cfgApi.loadConfig(acc);
      const paths = profilePaths(cfg);
      const sess = cfgApi.readPrivateCached(paths.session);
      const tpl = sess.data ? sess.data.tpl : null;
      let courses = null;
      let cachedAt = null;

      if (searchQ) {
        if (!(sess.data?.tpl?.query?.pairs?.length && sess.data?.state?.cookies?.length)) {
          return sendJson(res, 401, { error: '请先登录该账号后再检索教务课表。', code: 'SESSION_EXPIRED' });
        }
        const terms = searchQ.split(/\s+/).filter(Boolean).slice(0, 5);
        const queryOverrides = Object.assign({}, cfg.queryOverrides || {});
        terms.forEach((term, idx) => { queryOverrides['filter_list[' + idx + ']'] = term; });
        const searchCfg = Object.assign({}, cfg, { queryOverrides });
        try {
          const client = createClientFn(searchCfg, sess.data.tpl, sess.data.state);
          courses = await queryFn(client, true, () => {});
          cachedAt = new Date().toISOString();
        } catch (e) {
          if (e instanceof SessionExpiredError) {
            return sendJson(res, 401, { error: '登录会话已失效，请重新登录。', code: 'SESSION_EXPIRED' });
          }
          return sendJson(res, 502, { error: e.message || '教务服务端检索失败。' });
        }
        const { summaries, map } = groupCourseSummaries(courses, tpl);
        const existingMap = courseMaps.get(acc) || new Map();
        for (const [k, v] of map.entries()) existingMap.set(k, v);
        courseMaps.set(acc, existingMap);
        const raw = cfgApi.loadRawConfig();
        const accInfo = cfgApi.inspectAccount(raw, acc);
        return sendJson(res, 200, {
          ok: true,
          serverSearch: true,
          query: searchQ,
          count: summaries.length,
          totalRows: courses.length,
          cachedAt,
          tabs: accInfo.tabs || [],
          courses: summaries
        });
      }

      if (!refresh) {
        const cached = cfgApi.readPrivateCached(paths.list);
        const listFreshEnough = !sess.mtimeMs || !cached.mtimeMs || cached.mtimeMs >= sess.mtimeMs;
        if (Array.isArray(cached.data) && listFreshEnough) {
          courses = cached.data;
          cachedAt = cached.mtimeMs ? new Date(cached.mtimeMs).toISOString() : null;
        }
      }
      if (!courses) {
        if (!(sess.data?.tpl?.query?.pairs?.length && sess.data?.state?.cookies?.length)) {
          return sendJson(res, 401, { error: '请先登录该账号后再拉取可选课表。', code: 'SESSION_EXPIRED' });
        }
        try {
          const client = createClientFn(cfg, sess.data.tpl, sess.data.state);
          courses = await queryFn(client, true, (label) => {
            pushLog('分类「' + label + '」当前无可选课程或暂未开放，已跳过并继续加载其余分类。', 'WARN', acc);
          });
          fs.mkdirSync(paths.dir, { recursive: true });
          savePrivate(paths.list, courses);
          cfgApi.invalidatePrivateCache(paths.list);
          cachedAt = new Date().toISOString();
          pushLog('已刷新可选课表，共 ' + courses.length + ' 条记录。', 'OK', acc);
        } catch (e) {
          if (e instanceof SessionExpiredError) {
            return sendJson(res, 401, { error: '登录会话已失效，请重新登录。', code: 'SESSION_EXPIRED' });
          }
          return sendJson(res, 502, { error: e.message || '读取课程列表失败。' });
        }
      }

      const { summaries, map } = groupCourseSummaries(courses, tpl);
      courseMaps.set(acc, map);
      const raw = cfgApi.loadRawConfig();
      const accInfo = cfgApi.inspectAccount(raw, acc);
      return sendJson(res, 200, {
        ok: true,
        count: summaries.length,
        totalRows: courses.length,
        cachedAt,
        tabs: accInfo.tabs || [],
        courses: summaries
      });
    }

    if (method === 'POST' && sub === 'course-detail') {
      const body = await readJsonBody(req);
      const key = String(body.courseKey || '');
      const cfg = cfgApi.loadConfig(acc);
      const paths = profilePaths(cfg);
      const sess = cfgApi.readPrivateCached(paths.session);
      const tpl = sess.data ? sess.data.tpl : null;
      let map = courseMaps.get(acc);
      if (!map || !map.has(key)) {
        const cached = cfgApi.readPrivateCached(paths.list);
        if (Array.isArray(cached.data)) {
          map = groupCourseSummaries(cached.data, tpl).map;
          courseMaps.set(acc, map);
        }
      }
      const group = map && map.get(key);
      if (!group) return sendJson(res, 404, { error: '未找到该课程缓存，请先刷新课程列表。' });
      const course = group.representative;
      if (!(sess.data?.tpl?.query?.pairs?.length && sess.data?.state?.cookies?.length)) {
        return sendJson(res, 401, { error: '登录会话不存在，请先登录。', code: 'SESSION_EXPIRED' });
      }
      try {
        const client = createClientFn(cfg, sess.data.tpl, sess.data.state);
        const details = await client.detail(course);
        const sections = details
          .map(d => formatSectionDetail(course, d, d.jxb_id ? group.rowsByJxb.get(String(d.jxb_id).toUpperCase()) : null, tpl))
          .sort((a, b) => (a.jxbmc || a.jxb_id).localeCompare(b.jxbmc || b.jxb_id, 'zh-CN', { numeric: true }));
        return sendJson(res, 200, { ok: true, sections });
      } catch (e) {
        if (e instanceof NoClassError) {
          return sendJson(res, 200, { ok: true, sections: [], message: e.message || '当前暂无可选教学班。' });
        }
        if (e instanceof SessionExpiredError) {
          return sendJson(res, 401, { error: '登录会话已失效，请重新登录。', code: 'SESSION_EXPIRED' });
        }
        return sendJson(res, 502, { error: e.message || '查询教学班详情失败。' });
      }
    }

    if (method === 'POST' && sub === 'check') {
      const task = startRunTask(acc, { live: false, once: true });
      return sendJson(res, 202, { ok: true, task });
    }

    if (method === 'POST' && sub === 'start') {
      const body = await readJsonBody(req);
      if (body.confirmLive !== true) return sendJson(res, 400, { error: '必须显式确认后才能启动真实自动选课。' });
      const task = startRunTask(acc, { live: true, once: false });
      return sendJson(res, 202, { ok: true, task });
    }

    if (method === 'POST' && sub === 'stop') {
      const stopped = stopAccountTask(acc);
      return sendJson(res, 200, { ok: true, stopped });
    }

    if (method === 'POST' && sub === 'clear-pending') {
      const body = await readJsonBody(req);
      if (body.confirm !== 'CLEAR') return sendJson(res, 400, { error: '请输入 CLEAR 确认已完成官方课表核对。' });
      const paths = profilePaths(cfgApi.loadConfig(acc));
      fs.mkdirSync(paths.dir, { recursive: true });
      const release = acquire(paths.lock);
      try {
        fs.rmSync(paths.pending, { force: true });
        cfgApi.invalidatePrivateCache(paths.pending);
        pushLog('已清除待核对记录，防重复保护已解除。', 'WARN', acc, true);
      } finally {
        release();
      }
      emitStateChange();
      return sendJson(res, 200, { ok: true, state: buildStateSnapshot() });
    }

    if (method === 'POST' && sub === 'clear-cache') {
      if (activeRuns.has(acc)) return sendJson(res, 409, { error: '请先停止当前运行中的任务再清除缓存。' });
      const paths = profilePaths(cfgApi.loadConfig(acc));
      fs.mkdirSync(paths.dir, { recursive: true });
      const release = acquire(paths.lock);
      try {
        for (const f of [paths.session, paths.list]) {
          fs.rmSync(f, { force: true });
          cfgApi.invalidatePrivateCache(f);
        }
        courseMaps.delete(acc);
        pushLog('已清除登录会话与课程列表缓存（待核对记录已保留）。', 'INFO', acc, true);
      } finally {
        release();
      }
      emitStateChange();
      return sendJson(res, 200, { ok: true, state: buildStateSnapshot() });
    }

    if (method === 'POST' && sub === 'unlock-stale') {
      if (activeRuns.has(acc)) return sendJson(res, 409, { error: '当前程序正在运行该账号，无需解除锁。' });
      const raw = cfgApi.loadRawConfig();
      const info = cfgApi.inspectAccount(raw, acc);
      if (!info.locked) return sendJson(res, 200, { ok: true, message: '无运行锁。', state: buildStateSnapshot() });
      if (info.lockAlive) {
        return sendJson(res, 409, { error: '检测到进程 PID ' + info.lockPid + ' 仍在运行，禁止强制删除运行锁。' });
      }
      const paths = profilePaths(cfgApi.loadConfig(acc));
      fs.rmSync(paths.lock, { force: true });
      pushLog('已清理异常退出的残留运行锁 live.lock。', 'WARN', acc, true);
      emitStateChange();
      return sendJson(res, 200, { ok: true, state: buildStateSnapshot() });
    }

    return sendJson(res, 404, { error: '接口不存在。' });
  }

  const server = http.createServer((req, res) => {
    if (!isValidHost(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden Host');
    }
    let urlObj;
    try {
      urlObj = new URL(req.url, 'http://127.0.0.1:' + boundPort);
    } catch {
      res.writeHead(400);
      return res.end('Bad Request');
    }
    if (urlObj.pathname.startsWith('/api/')) {
      handleApi(req, res, urlObj).catch(err => {
        let status = err.statusCode;
        if (!status) {
          if (err instanceof StopError || /账号名只能包含/.test(err.message || '')) status = 400;
          else if (/运行锁/.test(err.message || '')) status = 409;
          else status = 500;
        }
        sendJson(res, status, { error: err.message || '服务内部错误。' });
      });
      return;
    }
    serveStaticUi(req, res, urlObj);
  });

  function cleanupInstanceFile() {
    if (instanceFile) {
      try { fs.rmSync(instanceFile, { force: true }); } catch { /* ignore */ }
      instanceFile = '';
    }
  }

  async function closeServer() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearIdleTimer();
    for (const acc of [...activeRuns.keys()]) stopAccountTask(acc);
    for (const res of sseClients) {
      try { if (res._jwxtPing) clearInterval(res._jwxtPing); res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    cleanupInstanceFile();
    await new Promise(resolve => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    releaseAll();
  }

  function start() {
    ensureDefaultAccount();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port || 0, options.host || '127.0.0.1', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        boundPort = addr.port;
        const baseUrl = 'http://127.0.0.1:' + boundPort;
        const launchUrl = baseUrl + '/?token=' + token;
        if (options.writeInstanceFile) {
          const tmpDir = path.join(cfgApi.DATA_DIR, '.tmp');
          fs.mkdirSync(tmpDir, { recursive: true });
          instanceFile = path.join(tmpDir, 'ui-instance.json');
          fs.writeFileSync(instanceFile, JSON.stringify({ url: launchUrl, port: boundPort, pid: process.pid }), 'utf8');
        }
        if (autoShutdownOnIdle) {
          const orphanMs = Math.max(10000, Number(options.orphanShutdownMs) || 180000);
          orphanTimer = setTimeout(() => {
            if (!everConnected && sseClients.size === 0 && !hasActiveRuns()) {
              closeServer().catch(() => {});
            }
          }, orphanMs);
          orphanTimer.unref();
        }
        resolve({ port: boundPort, baseUrl, launchUrl, token, server, close: closeServer });
      });
    });
  }

  return { start, close: closeServer, server, token };
}

async function startUiServer(opts = {}) {
  const launcher = !!opts.launcher;
  const ui = createUiServer({
    port: opts.port || 0,
    autoShutdownOnIdle: launcher,
    writeInstanceFile: launcher,
    notifyConnected: launcher
  });
  const info = await ui.start();
  const cleanup = () => { ui.close().finally(() => process.exit(0)); };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
  process.once('SIGBREAK', cleanup);

  if (launcher) {
    process.stdout.write('JWXT_UI_READY ' + JSON.stringify({ url: info.launchUrl, port: info.port, pid: process.pid }) + '\n');
  } else {
    console.log('nbt-Course 图形界面已启动：' + info.baseUrl + '（按 Ctrl+C 停止服务）');
    if (opts.openBrowser !== false) {
      let browserPath = '';
      try { browserPath = defaultConfigApi.loadRawConfig().browserPath || ''; } catch { /* ignore */ }
      openDesktopWindow(info.launchUrl, defaultConfigApi.DATA_DIR, browserPath);
    }
  }
  await new Promise(resolve => info.server.once('close', resolve));
  await ui.close();
  process.removeListener('SIGINT', cleanup);
  process.removeListener('SIGTERM', cleanup);
  process.removeListener('SIGBREAK', cleanup);
  process.exit(0);
}

module.exports = { createUiServer, startUiServer, sanitizeTargetInput, findDesktopBrowser, openDesktopWindow };
