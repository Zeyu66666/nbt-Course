'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeTargets, getPair } = require('./params');
const { StopError, DEFAULT_ORIGIN } = require('./http');
const { files, readPrivate } = require('./local');

const APP_DIR = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = process.env.JWXT_DATA_DIR ? path.resolve(process.env.JWXT_DATA_DIR) : APP_DIR;
const ACCOUNT_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/;

function sanitizeLogText(msg) {
  return String(msg)
    .replace(/https?:\/\/\S+/gi, '[地址已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 600);
}

function checkAccountName(name) {
  if (!name) return '';
  if (
    Object.hasOwn(Object.prototype, name) ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name) ||
    !ACCOUNT_RE.test(name)
  ) {
    throw new Error('账号名只能包含字母、数字、下划线、短横线或中文，长度 1-32');
  }
  return name;
}

function numOr(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function parseStart(input) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(input)) return NaN;
  const date = new Date(input.replace(' ', 'T'));
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return Number.isFinite(+date) && local.toISOString().slice(0, 19).replace('T', ' ') === input ? +date : NaN;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function createConfigApi(dataDir = DEFAULT_DATA_DIR, appDir = APP_DIR) {
  const DATA_DIR = path.resolve(dataDir);
  const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
  const EXAMPLE_CONFIG = fs.existsSync(path.join(DATA_DIR, 'config.example.json'))
    ? path.join(DATA_DIR, 'config.example.json')
    : path.join(appDir, 'config.example.json');
  const privateCache = new Map();

  function loadRawConfig() {
    const file = fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : EXAMPLE_CONFIG;
    if (!fs.existsSync(file)) throw new Error('找不到 config.json / config.example.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw.accounts || typeof raw.accounts !== 'object' || Array.isArray(raw.accounts)) raw.accounts = {};
    return raw;
  }

  function saveRawConfig(raw) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = CONFIG_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, CONFIG_FILE);
  }

  function loadConfig(account, warnFn) {
    const file = fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : EXAMPLE_CONFIG;
    if (!fs.existsSync(file)) throw new Error('找不到 config.json / config.example.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const acc = checkAccountName(account || '');
    if (acc && Object.keys(cfg.accounts || {}).some(n => n !== acc && n.toLowerCase() === acc.toLowerCase())) {
      throw new StopError('账号备注名大小写不一致，请核对配置。');
    }
    if (acc && cfg.accounts && typeof cfg.accounts === 'object' && cfg.accounts[acc] && typeof cfg.accounts[acc] === 'object') {
      const ov = cfg.accounts[acc];
      Object.keys(ov).forEach(k => { cfg[k] = ov[k]; });
    }
    cfg.account = acc;
    cfg.profileDir = acc ? path.join(DATA_DIR, 'accounts', acc) : DATA_DIR;
    if (cfg.origin && cfg.origin !== DEFAULT_ORIGIN) throw new StopError('仅支持本校 HTTPS 教务地址。');
    cfg.origin = String(cfg.origin || DEFAULT_ORIGIN).replace(/\/+$/, '');
    cfg.gnmkdm = String(cfg.gnmkdm || 'N253512');
    cfg.intervalMs = Math.max(1000, numOr(cfg.intervalMs, 1500));
    cfg.dryRun = true;
    cfg.liveAuthorized = false;
    if (file !== CONFIG_FILE && typeof warnFn === 'function') {
      warnFn('未找到 config.json，临时使用 config.example.json。请添加目标课程或复制配置。');
    }
    return cfg;
  }

  function knownAccounts(raw) {
    const set = {};
    Object.keys(raw.accounts || {}).forEach(n => { if (ACCOUNT_RE.test(n)) set[n] = true; });
    const dir = path.join(DATA_DIR, 'accounts');
    if (fs.existsSync(dir)) {
      fs.readdirSync(dir, { withFileTypes: true }).forEach(d => {
        if (d.isDirectory() && ACCOUNT_RE.test(d.name)) set[d.name] = true;
      });
    }
    return Object.keys(set);
  }

  function accountNames(cfg) {
    let names = [];
    if (cfg.accounts && typeof cfg.accounts === 'object') names = Object.keys(cfg.accounts);
    if (!names.length) {
      const dir = path.join(DATA_DIR, 'accounts');
      if (fs.existsSync(dir)) {
        names = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
      }
    }
    return names.filter(n => ACCOUNT_RE.test(n));
  }

  function numSetting(raw, acc, key, fallback) {
    const ov = raw.accounts && raw.accounts[acc] ? raw.accounts[acc] : {};
    const v = ov[key] !== undefined && ov[key] !== null && ov[key] !== '' ? ov[key] : raw[key];
    return numOr(v, fallback);
  }

  function strSetting(raw, acc, key, fallback) {
    const ov = raw.accounts && raw.accounts[acc] ? raw.accounts[acc] : {};
    const v = ov[key] !== undefined && ov[key] !== null ? ov[key] : raw[key];
    return v !== undefined && v !== null ? v : fallback;
  }

  function effectiveWaitMs(raw, acc) {
    return Math.max(numSetting(raw, acc, 'cooldownMs', 3000), numSetting(raw, acc, 'noClassCooldownMs', 60000));
  }

  function accountTargetsRaw(raw, acc) {
    const ov = raw.accounts && raw.accounts[acc] ? raw.accounts[acc] : {};
    return ov.targets ?? raw.targets ?? [];
  }

  function cleanRawTargets(arr) {
    return (Array.isArray(arr) ? arr : [arr])
      .map(x => (typeof x === 'string' ? { kw: x } : x))
      .filter(x => x && typeof x === 'object' && normalizeTargets([x]).length > 0);
  }

  function readPrivateCached(file) {
    if (!fs.existsSync(file)) {
      privateCache.delete(file);
      return { exists: false, data: null, error: null, mtimeMs: 0 };
    }
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      privateCache.delete(file);
      return { exists: false, data: null, error: null, mtimeMs: 0 };
    }
    const hit = privateCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return hit.result;
    }
    try {
      const data = readPrivate(file);
      const result = { exists: true, data, error: null, mtimeMs: stat.mtimeMs };
      privateCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, result });
      return result;
    } catch (e) {
      const result = { exists: true, data: null, error: e.message || '读取失败', mtimeMs: stat.mtimeMs };
      privateCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, result });
      return result;
    }
  }

  function invalidatePrivateCache(file) {
    if (file) privateCache.delete(file);
    else privateCache.clear();
  }

  function inspectAccount(raw, acc) {
    const profileDir = acc ? path.join(DATA_DIR, 'accounts', acc) : DATA_DIR;
    const paths = files(profileDir);
    const sess = readPrivateCached(paths.session);
    const hasSession = !!(sess.data?.tpl?.query?.pairs?.length && sess.data?.state?.cookies?.length);
    const pend = readPrivateCached(paths.pending);
    let listMtime = null;
    try {
      if (fs.existsSync(paths.list)) listMtime = fs.statSync(paths.list).mtime.toISOString();
    } catch { /* ignore */ }

    let locked = false;
    let lockPid = null;
    let lockAlive = false;
    if (fs.existsSync(paths.lock)) {
      locked = true;
      try {
        const pidText = fs.readFileSync(paths.lock, 'utf8').trim();
        const pidNum = parseInt(pidText, 10);
        if (Number.isInteger(pidNum) && pidNum > 0) {
          lockPid = pidNum;
          lockAlive = isPidAlive(pidNum);
        }
      } catch { /* ignore */ }
    }

    const rawTargets = cleanRawTargets(accountTargetsRaw(raw, acc));
    const normalizedTargets = normalizeTargets(rawTargets);
    const ov = raw.accounts && raw.accounts[acc] ? raw.accounts[acc] : {};
    const startAt = String((ov.startAt !== undefined ? ov.startAt : raw.startAt) || '');
    const stopAt = String((ov.stopAt !== undefined ? ov.stopAt : raw.stopAt) || '');

    let availableTabs = [];
    if (hasSession) {
      const tpl = sess.data.tpl || {};
      if (Array.isArray(tpl.tabs) && tpl.tabs.length) {
        availableTabs = tpl.tabs.map(t => ({
          id: String(t.id || t.kklxdm || ''),
          kklxdm: String(t.kklxdm || ''),
          name: String(t.name || ('分类 ' + (t.kklxdm || '')))
        }));
      } else {
        const kklx = String((tpl.query && getPair(tpl.query.pairs, 'kklxdm')) || (tpl.pageFields && tpl.pageFields.kklxdm) || '');
        const xkkz = String((tpl.query && getPair(tpl.query.pairs, 'xkkz_id')) || (tpl.pageFields && tpl.pageFields.xkkz_id) || tpl.xkkz || '');
        const mc = String((tpl.pageFields && (tpl.pageFields.kklxmc || tpl.pageFields.firstKklxmc)) || (kklx ? ('分类 ' + kklx) : '默认分类'));
        if (kklx || mc) {
          availableTabs = [{ id: kklx + (xkkz ? ':' + xkkz : ''), kklxdm: kklx, name: mc }];
        }
      }
    }

    return {
      name: acc,
      loggedIn: hasSession,
      sessionCorrupted: !!(sess.exists && sess.error),
      capturedAt: hasSession ? (sess.data.tpl?.meta?.capturedAt || null) : null,
      hasChoosed: !!(hasSession && sess.data.tpl?.choosed && Array.isArray(sess.data.tpl.choosed.pairs)),
      hasSubmitTpl: !!(hasSession && sess.data.tpl?.submit?.pairs?.length),
      tabs: availableTabs,
      hasCachedList: !!listMtime,
      cachedListAt: listMtime,
      pending: pend.data ? {
        at: pend.data.at || '',
        kch: pend.data.kch || '',
        kch_id: pend.data.kch_id || '',
        jxb_id: pend.data.jxb_id || '',
        xkxnm: pend.data.xkxnm || '',
        xkxqm: pend.data.xkxqm || ''
      } : null,
      pendingCorrupted: !!(pend.exists && pend.error),
      locked,
      lockPid,
      lockAlive,
      targets: rawTargets,
      normalizedTargets,
      settings: {
        watchIntervalMs: numSetting(raw, acc, 'watchIntervalMs', 1000),
        cooldownMs: numSetting(raw, acc, 'cooldownMs', 3000),
        noClassCooldownMs: numSetting(raw, acc, 'noClassCooldownMs', 60000),
        effectiveWaitMs: effectiveWaitMs(raw, acc),
        watchRateLimitBackoffMs: numSetting(raw, acc, 'watchRateLimitBackoffMs', 300000),
        watchHtmlBackoffMs: numSetting(raw, acc, 'watchHtmlBackoffMs', 60000),
        intervalMs: numSetting(raw, acc, 'intervalMs', 1500),
        errorCooldownMs: numSetting(raw, acc, 'errorCooldownMs', 5000),
        maxRunMs: numSetting(raw, acc, 'maxRunMs', 900000),
        startAt,
        stopAt,
        kklxdm: strSetting(raw, acc, 'kklxdm', ''),
        gnmkdm: String(strSetting(raw, acc, 'gnmkdm', 'N253512') || 'N253512'),
        browserPath: String(strSetting(raw, acc, 'browserPath', '') || ''),
        notify: strSetting(raw, acc, 'notify', true) !== false
      }
    };
  }

  return {
    APP_DIR: appDir,
    DATA_DIR,
    CONFIG_FILE,
    EXAMPLE_CONFIG,
    ACCOUNT_RE,
    sanitizeLogText,
    checkAccountName,
    numOr,
    parseStart,
    isPidAlive,
    loadRawConfig,
    saveRawConfig,
    loadConfig,
    knownAccounts,
    accountNames,
    numSetting,
    strSetting,
    effectiveWaitMs,
    accountTargetsRaw,
    cleanRawTargets,
    readPrivateCached,
    invalidatePrivateCache,
    inspectAccount
  };
}

const defaultApi = createConfigApi(DEFAULT_DATA_DIR, APP_DIR);

module.exports = {
  ...defaultApi,
  createConfigApi
};
