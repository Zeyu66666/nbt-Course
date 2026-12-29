'use strict';

const {
  clonePairs, getPair, hasPair, setPair, delPair, encodePairs,
  parseMaybeJson, extractList, formatXf, pickXkkz
} = require('./params');

const DEFAULT_ORIGIN = 'https://jwxt.nbt.edu.cn';
const DEFAULT_ENDPOINTS = {
  query: '/jwglxt/xsxk/zzxkyzb_cxZzxkYzbPartDisplay.html',
  detail: '/jwglxt/xsxk/zzxkyzbjk_cxJxbWithKchZzxkYzb.html',
  detailOld: '/jwglxt/xsxk/zzxkyzb_cxJxbWithKchZzxkYzb.html',
  submit: '/jwglxt/xsxk/zzxkyzbjk_xkBcZyZzxkYzb.html',
  submitOld: '/jwglxt/xsxk/zzxkyzb_xkBcZyZzxkYzb.html',
  choosed: '/jwglxt/xsxk/zzxkyzb_cxZzxkYzbChoosedDisplay.html',
  title: '/jwglxt/xsxk/zzxkyzb_cxXkTitleMsg.html'
};

class SessionExpiredError extends Error {
  constructor(message) {
    super(message || '登录会话已失效');
    this.name = 'SessionExpiredError';
  }
}

class NoClassError extends Error {
  constructor(message) {
    super(message || '当前没有可选教学班');
    this.name = 'NoClassError';
  }
}

class RejectedError extends Error {
  constructor(message) {
    super(message || '请求被服务器拒绝');
    this.name = 'RejectedError';
  }
}

// Read polling may wait out a rate limit, but a write must still stop.
class RateLimitError extends RejectedError {
  constructor(message, retryAfterMs) {
    super(message || '请求过于频繁，被学校限流');
    this.name = 'RateLimitError';
    this.retryAfterMs = Number(retryAfterMs) > 0 ? Number(retryAfterMs) : 0;
  }
}

function isRateLimitMessage(msg) {
  return /操作(?:过于)?频繁|请求(?:过于)?频繁|访问(?:过于)?频繁|操作过快|请求过多|频繁|限流|稍后再试|稍后重试|too many requests|rate.?limit/i.test(String(msg || ''));
}

function parseRetryAfter(value) {
  const text = String(value || '').trim();
  if (!text) return 0;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : 0;
}

class UpstreamHtmlError extends Error {
  constructor(message, snippet) {
    super(message || '接口返回了 HTML');
    this.name = 'UpstreamHtmlError';
    this.snippet = snippet || '';
  }
}

function pickValue() {
  for (var i = 0; i < arguments.length; i++) {
    var v = arguments[i];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) || typeof v === 'object') continue;
    if (String(v) !== '') return String(v);
  }
  return '';
}

class StopError extends Error {}
class TransientReadError extends Error {}

function validateUrl(raw, kind) {
  const url = new URL(raw, DEFAULT_ORIGIN);
  const allowed = [DEFAULT_ENDPOINTS[kind], DEFAULT_ENDPOINTS[kind + 'Old']].filter(Boolean);
  if (url.origin !== DEFAULT_ORIGIN || url.username || url.password || !allowed.includes(url.pathname)) {
    throw new StopError('接口地址与操作不匹配，已阻止发送。');
  }
  return url;
}

function blocked(msg) {
  return /禁选|未开始选课|选课未开始|暂未开放|不在选课时间|当前时间不可选课|无权限|没有权限|无权|禁止|不允许|不可选|不能选|限选|仅限|资格|非本专业|专业不符|年级不符|不在选课范围|未修|先修|已修|已获得学分|上限|学分已满|冲突|审核|审批|频繁|受限|拒绝|选课已结束|未到选课时间|未开放|不属于选课阶段/.test(msg);
}

function readList(res, label) {
  const j = res.json;
  const msg = j && typeof j === 'object' ? (j.msg || j.message || j.info || '') : (typeof j === 'string' ? j : '');
  if (isRateLimitMessage(msg)) {
    throw new RateLimitError(label + '被学校限流，稍后自动退避重试。');
  }
  if (j && (blocked(msg) || j.success === false || ['0', '-1', 'false'].includes(String(j.flag)))) {
    throw new RejectedError(label + '被拒绝，已停止。');
  }
  const items = extractList(j, null);
  if (!items || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new StopError(label + '格式无法确认，已停止。');
  }
  return items;
}

class JwxtClient {
  constructor(cfg, templates, state) {
    this.cfg = cfg || {};
    this.tpl = templates || {};
    this.state = state || { cookies: [] };
    this.origin = String(this.cfg.origin || DEFAULT_ORIGIN).replace(/\/+$/, '');
    if (this.origin !== DEFAULT_ORIGIN) throw new StopError('仅允许学校教务系统的 HTTPS 地址。');
    this.gnmkdm = String(this.cfg.gnmkdm || (this.tpl.meta && this.tpl.meta.gnmkdm) || 'N253512');
    this.referer = this.cfg.referer || (this.tpl.meta && this.tpl.meta.referer) ||
      (this.origin + '/jwglxt/xsxk/zzxkyzb_cxZzxkYzbIndex.html?gnmkdm=' + this.gnmkdm + '&layout=default');
    this.userAgent = this.cfg.userAgent || (this.tpl.meta && this.tpl.meta.userAgent) ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    this.csrf = (this.tpl.meta && this.tpl.meta.csrf) || '';
    this.timeoutMs = Math.max(1000, Math.min(60000, Number(this.cfg.timeoutMs) || 15000));
    this.deadline = Infinity;
    this.gate = this.cfg.gate || (async () => {});
    this.signal = this.cfg.signal || null;
    if (new URL(this.referer).origin !== DEFAULT_ORIGIN) throw new StopError('来源地址无效。');
  }

  resolveRaw(raw, kind) {
    var s = String(raw || '');
    if (!s) throw new Error('接口地址为空');
    if (!/^https?:\/\//i.test(s)) {
      s = this.origin + (s.charAt(0) === '/' ? '' : '/') + s;
    }
    var u = validateUrl(s, kind);
    if (!u.searchParams.has('gnmkdm')) u.searchParams.set('gnmkdm', this.gnmkdm);
    return u.toString();
  }

  resolve(name, fallbackRaw) {
    var raw = (this.cfg.endpoints && this.cfg.endpoints[name]) ||
      (this.tpl[name] && this.tpl[name].url) ||
      fallbackRaw || DEFAULT_ENDPOINTS[name];
    return this.resolveRaw(raw, name);
  }

  cookieHeader(urlString) {
    var u = new URL(urlString);
    if (u.origin !== DEFAULT_ORIGIN) throw new StopError('会话仅可发送至教务系统。');
    var host = u.hostname.toLowerCase();
    var pathname = u.pathname || '/';
    var now = Date.now() / 1000;
    var cookies = [];
    var list = this.state.cookies || [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c || !c.name) continue;
      if (c.expires && c.expires > 0 && c.expires < now) continue;
      var d = String(c.domain || '').toLowerCase().replace(/^\./, '');
      if (!d) continue;
      if (!(host === d || (c.domain.startsWith('.') && host.endsWith('.' + d)))) continue;
      var cp = c.path || '/';
      if (cp !== '/') {
        var prefix = cp.charAt(cp.length - 1) === '/' ? cp : cp + '/';
        if (!(pathname === cp || pathname.indexOf(prefix) === 0)) continue;
      }
      cookies.push(c);
    }
    cookies.sort(function (a, b) {
      return String(b.path || '/').length - String(a.path || '/').length;
    });
    return cookies.map(function (c) { return c.name + '=' + c.value; }).join('; ');
  }

  async post(url, pairs, immediateWrite = false) {
    await this.gate(this.deadline, immediateWrite, immediateWrite ? null : this.signal);
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new StopError('已到运行时限。');
    var headers = {
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Origin': this.origin,
      'Referer': this.referer,
      'User-Agent': this.userAgent,
      'X-Requested-With': 'XMLHttpRequest'
    };
    var cookie = this.cookieHeader(url);
    if (!cookie) throw new SessionExpiredError();
    if (cookie) headers.Cookie = cookie;
    if (this.csrf) headers.csrftoken = this.csrf;

    var res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: headers,
        body: encodePairs(pairs),
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.ceil(Math.min(this.timeoutMs, remaining)))
      });
    } catch (e) {
      var cause = e && e.cause ? (e.cause.code || e.cause.message) : e.message;
      if (/CERT|SSL|TLS|SELF_SIGNED/i.test(String(cause))) throw new StopError('证书或安全连接异常，已停止。');
      throw new TransientReadError('网络请求失败。');
    }

    var text = await res.text().catch(() => { throw new TransientReadError('读取响应中断。'); });
    var loc = res.headers.get('location') || '';
    if ([301, 302, 303, 307, 308].indexOf(res.status) > -1) {
      if (/authserver|login_slogin|jziotlogin|\/sso\b/i.test(loc)) {
        throw new SessionExpiredError('会话失效，需要重新登录。');
      }
      throw new StopError('接口重定向，已停止。');
    }
    if (res.status === 401) throw new SessionExpiredError();
    const retryAfter = res.headers.get('retry-after');
    if (res.status === 429 || (res.status >= 500 && retryAfter)) {
      throw new RateLimitError('HTTP ' + res.status + '，学校服务限流或繁忙。', parseRetryAfter(retryAfter));
    }
    if (res.status >= 400 && res.status < 500) {
      throw new RejectedError('HTTP ' + res.status + '，请求被拒绝或受限，已停止。');
    }
    if (res.status >= 500) throw new TransientReadError('服务器暂时不可用。');
    if (!res.ok) throw new StopError('服务器错误 HTTP ' + res.status);

    var t = String(text || '').replace(/^\uFEFF/, '').trim();
    if (t.charAt(0) === '<') {
      if (/authserver|统一身份认证|login_submit|pwdFromId|login_slogin|name=["']?lt["']?/i.test(text)) {
        throw new SessionExpiredError('登录态已失效，接口返回了统一认证/登录页');
      }
      throw new UpstreamHtmlError('接口返回了 HTML 页面（可能是会话过期、无权限、接口路径不对或系统维护）', t);
    }
    return { text: t, json: parseMaybeJson(t), url: url };
  }

  resolveTab(ref) {
    var tabs = Array.isArray(this.tpl && this.tpl.tabs) ? this.tpl.tabs : [];
    if (!tabs.length || ref === undefined || ref === null || ref === '') return null;
    if (typeof ref === 'object') {
      if (ref._tabId) {
        var exactObj = tabs.find(function (x) { return x && x.id === ref._tabId; });
        if (exactObj) return exactObj;
      }
      var objLx = ref.kklxdm !== undefined && ref.kklxdm !== null ? String(ref.kklxdm) : '';
      var objXk = ref.xkkz_id !== undefined && ref.xkkz_id !== null ? String(ref.xkkz_id) : '';
      if (objLx && objXk) {
        var both = tabs.find(function (x) { return x && String(x.kklxdm) === objLx && String(x.xkkz_id) === objXk; });
        if (both) return both;
      }
      if (objXk) {
        var byXk = tabs.find(function (x) { return x && String(x.xkkz_id) === objXk; });
        if (byXk) return byXk;
      }
      if (objLx) {
        var byLx = tabs.find(function (x) { return x && String(x.kklxdm) === objLx; });
        if (byLx) return byLx;
      }
      return null;
    }
    var s = String(ref).trim();
    if (!s) return null;
    var byId = tabs.find(function (x) { return x && x.id === s; });
    if (byId) return byId;
    var byCode = tabs.find(function (x) { return x && String(x.kklxdm) === s; });
    return byCode || null;
  }

  async query(kklxdm, page) {
    var t = this.tpl;
    var tab = this.resolveTab(kklxdm);
    var pairs;
    if (tab && tab.query && tab.query.pairs && tab.query.pairs.length) pairs = clonePairs(tab.query.pairs);
    else if (t.query && t.query.pairs && t.query.pairs.length) pairs = clonePairs(t.query.pairs);
    else if (t.ctx && t.ctx.length) pairs = clonePairs(t.ctx);
    else throw new Error('缺少查询请求模板，请先运行 node grab.js login 重新采集');

    var effectiveKklx = tab && tab.kklxdm ? String(tab.kklxdm)
      : (typeof kklxdm === 'string' || typeof kklxdm === 'number' ? String(kklxdm).split(':')[0] : '');
    if (effectiveKklx !== '') setPair(pairs, 'kklxdm', effectiveKklx);
    if (tab && tab.xkkz_id) setPair(pairs, 'xkkz_id', String(tab.xkkz_id));
    var kspage = page && page.kspage !== undefined ? page.kspage : 1;
    var jspage = page && page.jspage !== undefined ? page.jspage : Number(this.cfg.pageSize || 100);
    setPair(pairs, 'kspage', String(kspage));
    setPair(pairs, 'jspage', String(jspage));
    if (this.cfg.rwlx !== undefined && this.cfg.rwlx !== '') setPair(pairs, 'rwlx', String(this.cfg.rwlx));
    if (this.cfg.xkly !== undefined && this.cfg.xkly !== '') setPair(pairs, 'xkly', String(this.cfg.xkly));
    if (this.cfg.queryOverrides && typeof this.cfg.queryOverrides === 'object') {
      var keys = Object.keys(this.cfg.queryOverrides);
      for (var i = 0; i < keys.length; i++) setPair(pairs, keys[i], this.cfg.queryOverrides[keys[i]]);
    }

    var queryUrl = (tab && tab.query && tab.query.url) ? this.resolve('query', tab.query.url) : this.resolve('query');
    var res = await this.post(queryUrl, pairs);
    if (res.text === '0' || res.text === 'false') {
      throw new RejectedError('查询接口返回 0：选课未开放、无权限或参数被拒绝');
    }
    const list = readList(res, '课程列表');
    if (tab) {
      for (var j = 0; j < list.length; j++) {
        var row = list[j];
        if (!row._tabId) row._tabId = tab.id;
        if (!row._kklxmc && tab.name) row._kklxmc = tab.name;
        if ((row.kklxdm === undefined || row.kklxdm === null || row.kklxdm === '') && tab.kklxdm) row.kklxdm = tab.kklxdm;
        if ((row.xkkz_id === undefined || row.xkkz_id === null || row.xkkz_id === '') && tab.xkkz_id) row.xkkz_id = tab.xkkz_id;
      }
    }
    return { list: list, raw: res.json, text: res.text };
  }

  async queryAll(kklxdm) {
    var step = Math.max(1, Number(this.cfg.pageSize || 100));
    var maxPages = Math.min(50, Math.max(1, Number(this.cfg.maxPages || 50)));
    var all = [];
    var seen = {};
    var pages = 0;
    var last = null;
    let expected = 0;
    for (var p = 0; p < maxPages; p++) {
      const r = await this.query(kklxdm, { kspage: p * step + 1, jspage: (p + 1) * step });
      pages++;
      last = r;
      expected = Math.max(expected, Number(r.raw?.totalCount ?? r.raw?.total ?? r.raw?.records) || 0);
      var items = r.list || [];
      if (!items.length) break;
      var added = 0;
      for (var i = 0; i < items.length; i++) {
        var c = items[i];
        var key = JSON.stringify([c.kch_id, c.kch, c.jxb_id, c.xkxnm, c.xkxqm, c.kklxdm]);
        if (!seen[key]) {
          seen[key] = true;
          all.push(c);
          added++;
        }
      }
      const total = r.raw?.totalCount ?? r.raw?.total ?? r.raw?.records;
      if (Number(total) === all.length) break;
      if (added === 0) {
        if (Number(total) > all.length) throw new StopError('分页内容重复，课程列表不完整。');
        break;
      }
      if (p === maxPages - 1 && (items.length >= step || Number(total) > all.length))
        throw new StopError('达到分页上限，无法保证课程列表完整，已停止。');
    }
    if (all.length < expected) throw new StopError('课程列表未读取完整，已停止。');
    return { list: all, raw: last ? last.raw : null, text: last ? last.text : '', pages: pages };
  }

  async detail(course, cache) {
    var t = this.tpl;
    var tab = this.resolveTab(course);
    var f = Object.assign({}, t.pageFields || {}, (tab && tab.pageFields) || {});
    var pairs;
    if (tab && tab.query && tab.query.pairs && tab.query.pairs.length) pairs = clonePairs(tab.query.pairs);
    else if (t.detail && t.detail.pairs && t.detail.pairs.length) pairs = clonePairs(t.detail.pairs);
    else if (t.query && t.query.pairs && t.query.pairs.length) pairs = clonePairs(t.query.pairs);
    else if (t.ctx && t.ctx.length) pairs = clonePairs(t.ctx);
    else throw new Error('缺少选课上下文模板');

    ['kspage', 'jspage', 'jxbzb', 'bhjzckb'].forEach(function (k) { delPair(pairs, k); });
    Object.keys(f).forEach(function (k) {
      if (!/^[A-Za-z0-9_]+$/.test(k)) return;
      var v = f[k];
      if (v !== undefined && v !== null && String(v) !== '' && !hasPair(pairs, k)) {
        pairs.push([k, String(v)]);
      }
    });

    var kklx = pickValue(course.kklxdm, tab && tab.kklxdm, f.kklxdm, getPair(pairs, 'kklxdm'), this.cfg.kklxdm, '10');
    setPair(pairs, 'xkxskcgskg', '1');
    setPair(pairs, 'kklxdm', kklx);
    setPair(pairs, 'kch_id', pickValue(course.kch_id, course.kch));
    setPair(pairs, 'jxbzcxskg', '0');
    setPair(pairs, 'xkkz_id', pickValue(course.xkkz_id, tab && tab.xkkz_id, pickXkkz(course), f.xkkz_id, t.xkkz, getPair(pairs, 'xkkz_id')));
    setPair(pairs, 'cxbj', pickValue(course.cxbj, f.cxbj, '0'));
    setPair(pairs, 'fxbj', pickValue(course.fxbj, '0'));
    var carry = ['rwlx', 'xkly', 'xklc', 'xkxnm', 'xkxqm', 'njdm_id', 'zyh_id', 'xqh_id', 'jg_id', 'zyfx_id', 'bh_id'];
    for (var i = 0; i < carry.length; i++) {
      var k = carry[i];
      if (tab && tab[k]) setPair(pairs, k, String(tab[k]));
      else if (!hasPair(pairs, k) && f[k] !== undefined && f[k] !== null && String(f[k]) !== '') setPair(pairs, k, f[k]);
    }

    // A single course may yield all sections. Share only identical requests within this round.
    const endpoint = this.resolve('detail');
    const key = endpoint + '?' + encodePairs(pairs);
    if (cache && !cache.has(key)) cache.set(key, this.post(endpoint, pairs));
    const res = await (cache ? cache.get(key) : this.post(endpoint, pairs));
    if (res.text === '0' || res.text === 'false') {
      throw new NoClassError('教学班详情返回 0（当前无可用教学班/名额未放/未到轮次）');
    }
    const arr = readList(res, '教学班详情');
    const count = res.json.totalCount ?? res.json.total ?? res.json.records;
    if (Number(count) > arr.length) throw new StopError('教学班详情不完整，已停止。');
    if (!arr.length) throw new NoClassError('没有可用教学班');
    return arr;
  }

  prepareSubmission(course, detail) {
    var t = this.tpl;
    var tab = this.resolveTab(course) || this.resolveTab(detail);
    var f = Object.assign({}, t.pageFields || {}, (tab && tab.pageFields) || {});
    var captured = t.submit && t.submit.pairs && t.submit.pairs.length ? t.submit : null;
    var capturedMatchesTab = captured && (!tab || !tab.kklxdm || String(getPair(captured.pairs, 'kklxdm') || '') === String(tab.kklxdm));
    var pairs;
    if (capturedMatchesTab) {
      pairs = clonePairs(captured.pairs);
    } else {
      var basePairs = (tab && tab.query && tab.query.pairs) ? tab.query.pairs : (t.query && t.query.pairs ? t.query.pairs : (t.ctx || []));
      pairs = clonePairs(basePairs);
      ['kspage', 'jspage', 'jxbzb', 'bhjzckb', 'kch_id', 'kcmc', 'jxb_ids'].forEach(function (k) { delPair(pairs, k); });
    }
    if (!pairs.length) throw new Error('缺少提交参数模板或学生上下文');

    Object.keys(f).forEach(function (k) {
      if (!/^[A-Za-z0-9_]+$/.test(k)) return;
      var v = f[k];
      if (v !== undefined && v !== null && String(v) !== '' && !hasPair(pairs, k)) pairs.push([k, String(v)]);
    });

    var rlkz = pickValue(course.rlkz, detail.rlkz, f.rlkz, getPair(pairs, 'rlkz'));
    var cdrlkz = pickValue(course.cdrlkz, detail.cdrlkz, f.cdrlkz, getPair(pairs, 'cdrlkz'));
    var rlzlkz = pickValue(course.rlzlkz, detail.rlzlkz, f.rlzlkz, getPair(pairs, 'rlzlkz'));
    var sxbj = pickValue(course.sxbj, detail.sxbj,
      (rlkz === '1' || cdrlkz === '1' || rlzlkz === '1') ? '1' : '0',
      f.sxbj, getPair(pairs, 'sxbj'), '0');
    var kklx = pickValue(course.kklxdm, detail.kklxdm, tab && tab.kklxdm, f.kklxdm, getPair(pairs, 'kklxdm'), this.cfg.kklxdm, '10');
    var xkkz = pickValue(course.xkkz_id, tab && tab.xkkz_id, pickXkkz(course), f.xkkz_id, t.xkkz, getPair(pairs, 'xkkz_id'));
    var xf = formatXf(course.xf !== undefined && course.xf !== null ? course.xf : detail.xf);
    var kcmc = '(' + pickValue(course.kch, course.kch_id) + ')' + pickValue(course.kcmc, detail.kcmc) + ' - ' + xf + ' 学分';
    var encId = pickValue(detail.do_jxb_id, detail.jxb_id);
    if (!encId) throw new Error('详情未返回 do_jxb_id/jxb_id，无法提交');

    setPair(pairs, 'jxb_ids', encId);
    setPair(pairs, 'kch_id', pickValue(course.kch_id, course.kch));
    setPair(pairs, 'kcmc', kcmc);
    setPair(pairs, 'xkkz_id', xkkz);
    setPair(pairs, 'kklxdm', kklx);
    setPair(pairs, 'rwlx', pickValue(course.rwlx, detail.rwlx, f.rwlx, getPair(pairs, 'rwlx'), '2'));
    setPair(pairs, 'rlkz', rlkz || '0');
    setPair(pairs, 'cdrlkz', cdrlkz || '0');
    setPair(pairs, 'rlzlkz', rlzlkz || '0');
    setPair(pairs, 'sxbj', sxbj);
    setPair(pairs, 'xxkbj', pickValue(course.xxkbj, detail.xxkbj, f.xxkbj, getPair(pairs, 'xxkbj'), '0'));
    setPair(pairs, 'cxbj', pickValue(course.cxbj, detail.cxbj, f.cxbj, getPair(pairs, 'cxbj'), '0'));
    setPair(pairs, 'qz', pickValue(course.qz, detail.qz, f.qz, getPair(pairs, 'qz'), '0'));

    var optional = {
      xklc: pickValue(course.xklc, f.xklc, getPair(pairs, 'xklc')),
      xkxnm: pickValue(course.xkxnm, f.xkxnm, getPair(pairs, 'xkxnm')),
      xkxqm: pickValue(course.xkxqm, f.xkxqm, getPair(pairs, 'xkxqm')),
      njdm_id: pickValue(course.njdm_id, detail.njdm_id, tab && tab.njdm_id, f.njdm_id, getPair(pairs, 'njdm_id')),
      zyh_id: pickValue(course.zyh_id, detail.zyh_id, tab && tab.zyh_id, f.zyh_id, getPair(pairs, 'zyh_id'))
    };
    Object.keys(optional).forEach(function (k) {
      if (optional[k] !== '') setPair(pairs, k, optional[k]);
    });
    setPair(pairs, 'jcxx_id', pickValue(course.jcxx_id, detail.jcxx_id));

    // A write must never be retried on a second endpoint after a timeout.
    const endpoint = this.resolve('submit', detail.do_jxb_id ? DEFAULT_ENDPOINTS.submit : DEFAULT_ENDPOINTS.submitOld);
    return { endpoint, pairs };
  }

  async submit(request) {
    if (!this.cfg.liveAuthorized || this.cfg.dryRun !== false) throw new StopError('预检禁止提交。');
    validateUrl(request.endpoint, 'submit');
    return this.post(request.endpoint, request.pairs, this.cfg.watch === true);
  }

  async choosed() {
    const t = this.tpl.choosed;
    if (!t || !Array.isArray(t.pairs)) throw new StopError('缺少已选课表模板，请重新登录并打开已选课程。');
    const res = await this.post(this.resolve('choosed'), clonePairs(t.pairs));
    const list = readList(res, '已选课表');
    if (list.some(row => !row.jxb_id && !row.kch && !row.kch_id)) throw new StopError('已选课表缺少课程和教学班标识。');
    const count = res.json.totalCount ?? res.json.total ?? res.json.records;
    if (Number(count) > list.length) throw new StopError('已选课表存在未读取的分页，已停止。');
    return list;
  }
}

module.exports = {
  JwxtClient, DEFAULT_ORIGIN, StopError, validateUrl, blocked, TransientReadError,
  RateLimitError: RateLimitError, isRateLimitMessage: isRateLimitMessage, parseRetryAfter: parseRetryAfter,
  SessionExpiredError: SessionExpiredError,
  NoClassError: NoClassError,
  RejectedError: RejectedError,
  UpstreamHtmlError: UpstreamHtmlError,
  DEFAULT_ENDPOINTS: DEFAULT_ENDPOINTS
};
