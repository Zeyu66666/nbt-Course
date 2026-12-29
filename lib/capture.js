'use strict';

const fs = require('fs');
const path = require('path');
const { parsePairs, getPair } = require('./params');
const { files, savePrivate } = require('./local');
const { DEFAULT_ORIGIN } = require('./http');

class StageClosedError extends Error {
  constructor(message) {
    super(message || '当前不属于选课阶段');
    this.name = 'StageClosedError';
    this.code = 'STAGE_CLOSED';
  }
}

function profilePaths(cfg) {
  return files(cfg.profileDir);
}

function findBrowser(cfg) {
  var candidates = [
    cfg && cfg.browserPath,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return null;
}

function classifyUrl(rawUrl) {
  if (!rawUrl) return null;
  if (/zzxkyzb_cxZzxkYzbPartDisplay\.html/i.test(rawUrl)) return 'query';
  if (/zzxkyzb_cxZzxkYzbChoosed/i.test(rawUrl)) return 'choosed';
  if (/cxJxbWithKchZzxkYzb\.html/i.test(rawUrl)) return 'detail';
  if (/xkBcZyZzxkYzb\.html/i.test(rawUrl)) return 'submit';
  if (/cxXkTitleMsg\.html/i.test(rawUrl)) return 'title';
  return null;
}

function makeTabId(kklxdm, xkkzId) {
  return String(kklxdm || '') + (xkkzId ? ':' + String(xkkzId) : '');
}

function attachCapture(context, fresh, log) {
  var seen = {};
  if (!fresh.tabsById) fresh.tabsById = {};
  fresh.querySeq = 0;
  context.on('request', function (req) {
    try {
      if (req.method() !== 'POST') return;
      var kind = classifyUrl(new URL(req.url()).pathname);
      if (!kind) return;
      var raw = req.postData();
      if (!raw && kind !== 'choosed') return;
      var u = new URL(req.url());
      if (u.origin !== DEFAULT_ORIGIN || !u.pathname.startsWith('/jwglxt/xsxk/')) return;
      var pairs = parsePairs(raw);
      if (!pairs.length && kind !== 'choosed') return;
      var entry = { url: u.pathname + u.search, pairs: pairs, capturedAt: new Date().toISOString() };
      if (kind !== 'query' || !fresh.query) fresh[kind] = entry;

      if (kind === 'query') {
        var qKklx = String(getPair(pairs, 'kklxdm') || '');
        var qXkkz = String(getPair(pairs, 'xkkz_id') || '');
        var tabId = makeTabId(qKklx, qXkkz);
        if (!fresh.tabsById[tabId]) {
          fresh.tabsById[tabId] = {
            id: tabId,
            kklxdm: qKklx,
            xkkz_id: qXkkz,
            name: '',
            query: entry,
            pageFields: {}
          };
        } else {
          fresh.tabsById[tabId].query = entry;
        }
        fresh.lastQueryTabId = tabId;
        fresh.querySeq = (fresh.querySeq || 0) + 1;
      }

      if (!fresh.ctx && (kind === 'query' || kind === 'choosed' || pairs.some(function (p) { return p[0] === 'bh_id'; }))) {
        fresh.ctx = pairs.map(function (p) { return [p[0], p[1]]; });
      }
      var xk = pairs.filter(function (p) { return p[0] === 'xkkz_id'; })[0];
      if (xk && xk[1] && !fresh.xkkz) fresh.xkkz = xk[1];

      var h = req.headers() || {};
      var csrf = h['csrftoken'] || h['x-csrf-token'] || h['x-csrftoken'];
      if (!csrf) {
        var cp = pairs.filter(function (p) { return p[0] === 'csrftoken'; })[0];
        if (cp) csrf = cp[1];
      }
      if (csrf) fresh.meta.csrf = csrf;

      var seenKey = kind === 'query' ? (kind + ':' + fresh.lastQueryTabId) : kind;
      if (!seen[seenKey]) {
        seen[seenKey] = true;
        log('[抓包] 捕获到 ' + kind + ' 请求: ' + u.pathname + '（' + pairs.length + ' 个字段）');
      }
    } catch (e) { /* 忽略无法解析的请求 */ }
  });
}

async function scanCategoryTabs(context) {
  var tabs = [];
  var seen = {};
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      if (!frames[f].url().startsWith(DEFAULT_ORIGIN + '/jwglxt/xsxk/')) continue;
      try {
        var found = await frames[f].evaluate(function () {
          var out = [];
          var els = document.querySelectorAll('#nav_tab a, .nav-tabs a, a[onclick*="queryCourse"]');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            var onclick = String(el.getAttribute('onclick') || '');
            if (!text || text.length > 32) continue;
            var m = onclick.match(/queryCourse\s*\([^,]*,\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"](?:\s*,\s*['"]([^'"]*)['"])?(?:\s*,\s*['"]([^'"]*)['"])?/i);
            if (!m) continue;
            out.push({
              index: i,
              name: text,
              kklxdm: m[1] || '',
              xkkz_id: m[2] || '',
              njdm_id: m[3] || '',
              zyh_id: m[4] || ''
            });
          }
          return out;
        });
        if (!Array.isArray(found)) continue;
        for (var i = 0; i < found.length; i++) {
          var item = found[i];
          var id = makeTabId(item.kklxdm, item.xkkz_id);
          if (!id || seen[id]) continue;
          seen[id] = true;
          tabs.push({
            id: id,
            name: item.name,
            kklxdm: item.kklxdm,
            xkkz_id: item.xkkz_id,
            njdm_id: item.njdm_id,
            zyh_id: item.zyh_id
          });
        }
      } catch (e) { /* ignore */ }
    }
  }
  return tabs;
}

async function dismissInfoModals(context) {
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      if (!frames[f].url().startsWith(DEFAULT_ORIGIN + '/jwglxt/xsxk/')) continue;
      try {
        await frames[f].evaluate(function () {
          var modals = document.querySelectorAll('.bootbox.in, .modal.in, .modal.show');
          for (var i = 0; i < modals.length; i++) {
            var btns = modals[i].querySelectorAll('button, a');
            for (var j = 0; j < btns.length; j++) {
              var t = String(btns[j].textContent || '').replace(/\s+/g, '').trim();
              if (t === '确定' || t === '关闭' || t === '知道了' || t === '×') {
                btns[j].click();
                break;
              }
            }
          }
        });
      } catch (e) { /* ignore */ }
    }
  }
}

async function clickCategoryTab(context, tab) {
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      if (!frames[f].url().startsWith(DEFAULT_ORIGIN + '/jwglxt/xsxk/')) continue;
      try {
        var ok = await frames[f].evaluate(function (target) {
          var els = document.querySelectorAll('#nav_tab a, .nav-tabs a, a[onclick*="queryCourse"]');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var onclick = String(el.getAttribute('onclick') || '');
            var text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            var matched = (target.xkkz_id && onclick.indexOf(target.xkkz_id) >= 0) ||
              (target.name && text === target.name && onclick.indexOf('queryCourse') >= 0);
            if (matched) {
              try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
              el.click();
              return true;
            }
          }
          return false;
        }, { name: tab.name, xkkz_id: tab.xkkz_id });
        if (ok) return true;
      } catch (e) { /* ignore */ }
    }
  }
  return false;
}

async function grabPageFields(context) {
  var out = {};
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      if (!frames[f].url().startsWith(DEFAULT_ORIGIN + '/jwglxt/xsxk/')) continue;
      try {
        var obj = await frames[f].evaluate(function () {
          var o = {};
          var els = document.querySelectorAll('input[type=hidden],select');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var k = el.id || el.name;
            if (!k || /passw|pwd|secret|ticket|token|^lt$|verification/i.test(k)) continue;
            var type = String(el.type || '').toLowerCase();
            if (type === 'password' || type === 'file') continue;
            if (type === 'checkbox' || type === 'radio') {
              if (el.checked) o[k] = el.value || '1';
              continue;
            }
            if (el.value !== undefined && String(el.value) !== '') o[k] = String(el.value);
          }
          return o;
        });
        var keys = Object.keys(obj);
        for (var i = 0; i < keys.length; i++) {
          if (out[keys[i]] === undefined) out[keys[i]] = obj[keys[i]];
        }
      } catch (e) { /* frame 可能正在导航 */ }
    }
  }
  return out;
}

async function grabPageText(context) {
  var texts = [];
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      try {
        var t = await frames[f].evaluate(function () { return document.body ? String(document.body.innerText || '') : ''; });
        if (t) texts.push(t);
      } catch (e) { /* ignore */ }
    }
  }
  return texts.join('\n');
}

async function grabCsrf(context) {
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      if (!frames[f].url().startsWith(DEFAULT_ORIGIN + '/jwglxt/xsxk/')) continue;
      try {
        var token = await frames[f].evaluate(function () {
          if (typeof window.csrftoken !== 'undefined' && window.csrftoken) return String(window.csrftoken);
          var input = document.querySelector('input[name="csrftoken"]');
          if (input && input.value) return String(input.value);
          var meta = document.querySelector('meta[name="csrf-token"]');
          if (meta && meta.content) return String(meta.content);
          return '';
        });
        if (token) return token;
      } catch (e) { /* ignore */ }
    }
  }
  return '';
}

async function scanMenu(context) {
  var items = [];
  var seen = {};
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      try {
        var found = await frames[f].evaluate(function () {
          var out = [];
          var els = document.querySelectorAll('a,[onclick],li,span,button');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 40 || text.indexOf('选课') < 0) continue;
            out.push({
              text: text,
              href: String(el.getAttribute('href') || el.getAttribute('onclick') || '')
            });
            if (out.length >= 80) break;
          }
          return out;
        });
        for (var i = 0; i < found.length; i++) {
          var key = found[i].text + '|' + found[i].href;
          if (!seen[key]) {
            seen[key] = true;
            items.push(found[i]);
          }
        }
      } catch (e) { /* ignore */ }
    }
  }
  return items;
}

function pickMenuUrl(items, origin) {
  for (var i = 0; i < items.length; i++) {
    var m = String(items[i].href || '').match(/(?:https?:\/\/[^'"\s)]+)?\/?jwglxt\/xsxk\/[^'"\s)]+/);
    if (!m) continue;
    var u = m[0];
    if (!/^https?:\/\//i.test(u)) u = origin + (u.charAt(0) === '/' ? '' : '/') + u;
    if (new URL(u).origin !== origin) continue;
    if (/zzxkyzb_cxZzxkYzbIndex\.html|zzxkyzb_cxZzxkYzbDisplay\.html/i.test(u)) return u;
  }
  return null;
}

async function clickQuery(context) {
  var pages = context.pages();
  for (var p = 0; p < pages.length; p++) {
    var frames = pages[p].frames();
    for (var f = 0; f < frames.length; f++) {
      if (!frames[f].url().startsWith(DEFAULT_ORIGIN + '/jwglxt/xsxk/')) continue;
      try {
        var ok = await frames[f].evaluate(function () {
          var els = document.querySelectorAll('button,a,input[type="button"],input[type="submit"],[role="button"]');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var t = String(el.textContent || el.value || '').replace(/\s+/g, '').trim();
            if (t === '查询' || t === '搜索' || t === '检索') {
              if (el.offsetParent !== null) {
                el.click();
                return true;
              }
            }
          }
          return false;
        });
        if (ok) return true;
      } catch (e) { /* ignore */ }
    }
  }
  return false;
}

async function captureSession(cfg, log, browserType) {
  var exe = findBrowser(cfg);
  if (!exe) throw new Error('未找到 Chrome/Edge，请在 config.json 里设置 browserPath');
  var paths = profilePaths(cfg);
  fs.mkdirSync(paths.dir, { recursive: true });

  var origin = String(cfg.origin || 'https://jwxt.nbt.edu.cn').replace(/\/+$/, '');
  var gnmkdm = String(cfg.gnmkdm || 'N253512');
  var selectUrl = origin + '/jwglxt/xsxk/zzxkyzb_cxZzxkYzbIndex.html?gnmkdm=' + gnmkdm + '&layout=default';
  var fresh = {
    meta: { capturedAt: new Date().toISOString(), gnmkdm: gnmkdm, referer: selectUrl },
    pageFields: {}
  };

  if (origin !== DEFAULT_ORIGIN) throw new Error('仅允许学校教务系统的 HTTPS 地址。');
  // The portable runtime may not have write access to the user's default TEMP.
  const tmp = path.join(paths.dir, '.tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const original = { TMP: process.env.TMP, TEMP: process.env.TEMP };
  let browser;
  try {
    process.env.TMP = process.env.TEMP = tmp;
    const chromium = browserType || require('playwright-core').chromium;
    browser = await chromium.launch({ executablePath: exe, headless: false });
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  log('请只完成本人登录和查询，采集期间不要手动选课或退课。');
  try {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1366, height: 860 } });
    attachCapture(context, fresh, log);
    const page = await context.newPage();
    await page.goto(selectUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      .catch(() => { throw new Error('无法安全打开教务系统，请核对网络及证书。'); });

    var deadline = Date.now() + Math.min(15, Math.max(1, Number(cfg.loginTimeoutMin) || 8)) * 60000;
    var onSelection = false;
    var navCount = 0;
    var announced = false;
    var lastClick = 0;
    var querySeenAt = 0;
    var closedCount = 0;
    var stageClosedRe = /不属于选课阶段|没有按钮操作权限|未到选课时间|当前时间不可选课|不在选课时间|选课已结束|选课未开始|当前功能[^\n]{0,20}权限/;

    while (Date.now() < deadline) {
      await page.waitForTimeout(1000);

      var u = page.url();
      if (/authserver\.nbt\.edu\.cn|\/authserver\//i.test(u)) {
        onSelection = false;
        if (!announced) {
          log('请在已打开的 Chrome 窗口里完成统一身份认证登录（验证码/滑块也在这里手动完成）。');
          log('登录成功后脚本会自动跳回教务系统并继续，不需要关闭窗口。');
          announced = true;
        }
        continue;
      }
      if (!u.startsWith(DEFAULT_ORIGIN + '/')) continue;
      if (/login_slogin|\/sso\/jziotlogin/i.test(u)) continue;
      if (onSelection && !/\/xsxk\//i.test(u)) onSelection = false;

      if (!onSelection) {
        if (/\/xsxk\/.*(Index|Display)/i.test(u)) {
          onSelection = true;
          fresh.meta.referer = u;
          fresh.pageFields = {};
          log('已进入选课页面。');
          continue;
        }

        log('统一认证已完成。');
        await page.waitForTimeout(800);
        var menu = await scanMenu(context).catch(function () { return []; });
        if (menu.length) {
          var menuUrl = pickMenuUrl(menu, origin);
          if (menuUrl) {
            log('使用教务菜单中的选课页。');
            selectUrl = menuUrl;
            fresh.meta.referer = selectUrl;
          }
        } else {
          log('当前页面 DOM 里没有找到“选课”菜单项（可能被隐藏或当前角色未渲染），改走选课直达地址。');
        }

        if (navCount >= 3) {
          throw new Error('多次打开选课页仍被重定向，可能当前账号没有选课权限、选课未开放或统一认证会话未建立');
        }
        navCount++;
        fresh.pageFields = {};
        await page.goto(selectUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
          .catch(() => { throw new Error('无法安全打开选课页，请检查网络及证书。'); });
        await page.waitForTimeout(1200);
        var fin = page.url();
        if (fin.startsWith(DEFAULT_ORIGIN + '/') && /\/xsxk\/.*(Index|Display)/i.test(fin)) {
          onSelection = true;
          fresh.meta.referer = fin;
          fresh.pageFields = {};
          log('已进入选课页面。');
        }
        continue;
      }

      try { Object.assign(fresh.pageFields, await grabPageFields(context)); } catch (e) { /* frame changed */ }
      const csrf = await grabCsrf(context);
      if (csrf) fresh.meta.csrf = csrf;
      if (!fresh.query) {
        var pageText = await grabPageText(context).catch(function () { return ''; });
        var stageMatch = pageText.match(stageClosedRe);
        if (stageMatch) {
          closedCount++;
          if (closedCount >= 2) {
            throw new StageClosedError('学校提示当前不能选课，已停止，未更新会话。');
          }
        } else {
          closedCount = 0;
        }
      }

      if (fresh.query && !querySeenAt) querySeenAt = Date.now();
      if (!fresh.query && Date.now() - lastClick > 3000) {
        lastClick = Date.now();
        var clicked = await clickQuery(context).catch(function () { return false; });
        if (clicked) log('页面没有自动发出查询请求，已尝试点击“查询”按钮触发一次。');
      }

      if (fresh.query && !fresh.choosed && !fresh.announced) {
        log('如页面未显示已选课程，请在浏览器中打开“已选课程”以便核对。请勿手动选课或退课。');
        fresh.announced = true;
      }
      if (fresh.query && ((fresh.choosed && Object.keys(fresh.pageFields).length) ||
          Date.now() - querySeenAt > 20000)) break;
    }
    if (!onSelection || !fresh.query) throw new Error('未捕获到真实查询，登录或选课页超时，未更新会话。');
    if (fresh.submit) throw new Error('登录期间检测到提交，请先到官方课表核对。未更新会话。');

    // Sync initial tab metadata and automatically capture all open category tabs (主修/通识/微专业等, read-only).
    var initialTabId = fresh.lastQueryTabId || makeTabId(
      getPair(fresh.query.pairs, 'kklxdm') || fresh.pageFields.kklxdm || '',
      getPair(fresh.query.pairs, 'xkkz_id') || fresh.pageFields.xkkz_id || fresh.xkkz || ''
    );
    if (fresh.tabsById && fresh.tabsById[initialTabId]) {
      fresh.tabsById[initialTabId].pageFields = Object.assign({}, fresh.pageFields);
      if (!fresh.tabsById[initialTabId].name) {
        fresh.tabsById[initialTabId].name = String(fresh.pageFields.kklxmc || fresh.pageFields.firstKklxmc || '');
      }
    }

    var discoveredTabs = await scanCategoryTabs(context).catch(function () { return []; });
    if (discoveredTabs.length) {
      for (var ti = 0; ti < discoveredTabs.length; ti++) {
        var dt = discoveredTabs[ti];
        if (fresh.tabsById && fresh.tabsById[dt.id]) {
          fresh.tabsById[dt.id].name = dt.name || fresh.tabsById[dt.id].name;
          if (dt.njdm_id) fresh.tabsById[dt.id].njdm_id = dt.njdm_id;
          if (dt.zyh_id) fresh.tabsById[dt.id].zyh_id = dt.zyh_id;
        }
      }
      var missingTabs = discoveredTabs.filter(function (dt) { return !(fresh.tabsById && fresh.tabsById[dt.id]); });
      if (missingTabs.length) {
        log('检测到 ' + discoveredTabs.length + ' 个开放选课分类（' +
          discoveredTabs.map(function (x) { return x.name; }).join('、') + '），正在只读采集其余分类模板…');
        // Wait for the initial tab to settle before switching tabs.
        await page.waitForTimeout(700);
        for (var mi = 0; mi < missingTabs.length; mi++) {
          var mt = missingTabs[mi];
          await dismissInfoModals(context).catch(function () {});
          var seqBefore = fresh.querySeq || 0;
          var clickedTab = await clickCategoryTab(context, mt).catch(function () { return false; });
          if (!clickedTab) {
            log('分类「' + mt.name + '」未找到可点击页签，继续采集下一分类。', 'WARN');
            continue;
          }
          var startedAt = Date.now();
          var tabDeadline = startedAt + 6500;
          var retriedClick = false;
          var nudgedQuery = false;
          var matchedTabId = '';
          while (Date.now() < tabDeadline) {
            if (fresh.tabsById && fresh.tabsById[mt.id]) {
              matchedTabId = mt.id;
              break;
            }
            if ((fresh.querySeq || 0) > seqBefore && fresh.lastQueryTabId && fresh.tabsById && fresh.tabsById[fresh.lastQueryTabId]) {
              var cand = fresh.tabsById[fresh.lastQueryTabId];
              if (!cand.name && cand.id !== initialTabId) {
                matchedTabId = fresh.lastQueryTabId;
                break;
              }
            }
            await page.waitForTimeout(300);
            var elapsed = Date.now() - startedAt;
            if (!retriedClick && elapsed >= 1800) {
              retriedClick = true;
              await dismissInfoModals(context).catch(function () {});
              await clickCategoryTab(context, mt).catch(function () { return false; });
            } else if (!nudgedQuery && elapsed >= 3600) {
              nudgedQuery = true;
              await clickQuery(context).catch(function () { return false; });
            }
          }
          // Let Display/PartDisplay responses and loading masks finish before reading DOM or clicking next tab.
          await page.waitForTimeout(900);
          await dismissInfoModals(context).catch(function () {});
          if (matchedTabId && fresh.tabsById && fresh.tabsById[matchedTabId]) {
            var tabFields = await grabPageFields(context).catch(function () { return {}; });
            var rec = fresh.tabsById[matchedTabId];
            rec.name = mt.name || String(tabFields.kklxmc || rec.name || '');
            rec.njdm_id = mt.njdm_id || String(tabFields.njdm_id || '');
            rec.zyh_id = mt.zyh_id || String(tabFields.zyh_id || '');
            rec.pageFields = Object.assign({}, fresh.pageFields, tabFields);
          } else {
            log('分类「' + mt.name + '」当前没有课程字段或未触发查询，已自动跳过并继续检查其余分类。', 'WARN');
          }
        }
      }
    }

    var orderedTabs = [];
    var addedTabIds = {};
    for (var oi = 0; oi < discoveredTabs.length; oi++) {
      var dTab = discoveredTabs[oi];
      var did = dTab.id;
      if (fresh.tabsById && fresh.tabsById[did] && !addedTabIds[did]) {
        addedTabIds[did] = true;
        orderedTabs.push(fresh.tabsById[did]);
      } else if (fresh.tabsById) {
        var altKey = Object.keys(fresh.tabsById).find(function (tid) {
          return !addedTabIds[tid] && fresh.tabsById[tid].name === dTab.name;
        });
        if (altKey) {
          addedTabIds[altKey] = true;
          orderedTabs.push(fresh.tabsById[altKey]);
        }
      }
    }
    if (fresh.tabsById) {
      Object.keys(fresh.tabsById).forEach(function (tid) {
        if (!addedTabIds[tid]) {
          addedTabIds[tid] = true;
          orderedTabs.push(fresh.tabsById[tid]);
        }
      });
    }
    if (orderedTabs.length) {
      fresh.tabs = orderedTabs;
      var tabNames = orderedTabs.map(function (x) { return x.name || ('分类 ' + x.kklxdm); }).join('、');
      log('已采集 ' + orderedTabs.length + ' 个选课分类：' + tabNames);
    }
    delete fresh.tabsById;
    delete fresh.lastQueryTabId;
    delete fresh.querySeq;

    if (fresh.submit) throw new Error('登录期间检测到提交，请先到官方课表核对。未更新会话。');
    fresh.meta.userAgent = await page.evaluate(() => navigator.userAgent);
    fresh.meta.capturedAt = new Date().toISOString();
    const state = { cookies: await context.cookies(origin + '/jwglxt/xsxk/') };
    if (!state.cookies.length) throw new Error('没有可用的教务会话。');
    const session = { tpl: fresh, state };
    savePrivate(paths.session, session);
    log('已用 Windows 当前用户加密保存教务会话和模板。');
    if (!fresh.choosed) log('未捕获已选课表查询，只能查课和预检。请重新登录并打开已选课程。', 'WARN');
    return session;
  } catch (e) {
    if (e instanceof StageClosedError) throw e;
    if (e.name === 'TimeoutError' || e.message.includes('Target page') || e.message.includes('browser has been closed'))
      throw new Error('浏览器已关闭或登录超时，未更新会话。');
    throw e;
  } finally {
    await browser.close().catch(function () {});
  }
}

module.exports = {
  captureSession: captureSession,
  profilePaths: profilePaths,
  StageClosedError: StageClosedError
};
