'use strict';

(function () {
  const TOKEN = window.__JWXT_TOKEN__ || '';

  const state = {
    snapshot: null,
    currentAccount: '',
    logFilter: 'all',
    allAccountsMode: false,
    editingTargetIndex: -1,
    pickerCourses: [],
    pickerTabs: [],
    pickerCategory: 'all',
    pickerServerQuery: '',
    pickerServerCourses: null,
    pickerSearching: false,
    pickerSearchSeq: 0,
    pickerSearchTimer: null,
    pickerCachedAt: null,
    pickerLoading: false,
    pickerSections: new Map(),
    pickerExpanded: new Set(),
    confirmAllMode: false
  };

  const $ = id => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg, kind = 'info') {
    const box = $('toast-container');
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => { el.remove(); }, 3200);
  }

  async function api(method, url, body) {
    const opts = {
      method,
      headers: { 'X-JWXT-Token': TOKEN }
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ('请求失败 (' + res.status + ')'));
      err.status = res.status;
      err.code = data.code || '';
      throw err;
    }
    return data;
  }

  function formatTimeShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(+d)) return '';
    return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  }

  function parseStartLocal(str) {
    if (!str || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(str)) return NaN;
    return +new Date(str.replace(' ', 'T'));
  }

  function isStartExpired(str) {
    if (!str) return false;
    const ms = parseStartLocal(str);
    return !Number.isFinite(ms) || ms <= Date.now();
  }

  function toDatetimeLocalValue(str) {
    if (!str || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(str)) return '';
    return str.replace(' ', 'T');
  }

  function fromDatetimeLocalValue(val) {
    const s = String(val || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s)) return s.replace('T', ' ') + ':00';
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(s)) return s.replace('T', ' ');
    return s.replace('T', ' ');
  }

  function formatCompactRange(startAt, stopAt) {
    if (startAt && stopAt) {
      const sameDay = startAt.slice(0, 10) === stopAt.slice(0, 10);
      return startAt.slice(5, 16) + ' → ' + (sameDay ? stopAt.slice(11, 16) : stopAt.slice(5, 16));
    }
    if (startAt) return startAt.slice(5, 16) + ' 开始';
    if (stopAt) return stopAt.slice(5, 16) + ' 结束';
    return '';
  }

  function formatDateTimeLocal(date) {
    const pad = n => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
      pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
  }

  function formatCountdown(targetMs) {
    const diff = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
    const h = Math.floor(diff / 3600);
    const m = Math.floor((diff % 3600) / 60);
    const s = diff % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? (pad(h) + ':' + pad(m) + ':' + pad(s)) : (pad(m) + ':' + pad(s));
  }

  function getAccount(name) {
    if (!state.snapshot) return null;
    return state.snapshot.accounts.find(a => a.name === name) || state.snapshot.accounts[0] || null;
  }

  function getTask(name) {
    if (!state.snapshot || !state.snapshot.tasks) return null;
    return state.snapshot.tasks[name] || null;
  }

  function isTaskActive(task) {
    return !!task && ['logging_in', 'checking', 'waiting_start', 'running', 'backing_off'].includes(task.status);
  }

  function anyAccountActive() {
    if (!state.snapshot) return false;
    return Object.values(state.snapshot.tasks || {}).some(isTaskActive);
  }

  function targetDisplayTitle(rawTarget, liveInfo) {
    if (liveInfo && liveInfo.courseName) return liveInfo.courseName;
    if (rawTarget.kw) return rawTarget.kw;
    if (rawTarget.jxbmc) return rawTarget.jxbmc;
    if (rawTarget.kch) return '课程 ' + rawTarget.kch;
    if (rawTarget.teacher) return '教师 ' + rawTarget.teacher;
    if (rawTarget.jxb) return '教学班 ' + String(rawTarget.jxb).slice(0, 12) + '…';
    return '未命名目标';
  }

  function seatBadgeHtml(seats) {
    if (!seats || seats.available === null || seats.available === undefined) {
      if (seats && seats.capacity != null) return '<span class="pill pill-muted">容量 ' + esc(seats.capacity) + '</span>';
      return '<span class="pill pill-muted">余量未知</span>';
    }
    if (seats.available > 0) {
      const cap = seats.capacity != null ? ' / ' + seats.capacity : '';
      return '<span class="pill pill-green">余 ' + esc(seats.available) + esc(cap) + '</span>';
    }
    const text = seats.capacity != null && seats.taken != null ? ('满员 ' + seats.taken + '/' + seats.capacity) : '满员';
    return '<span class="pill pill-amber">' + esc(text) + '</span>';
  }

  function targetStatusBadge(liveInfo) {
    if (!liveInfo) return '<span class="pill pill-muted">待检查</span>';
    switch (liveInfo.status) {
      case 'confirmed': return '<span class="pill pill-green">✓ 已选上</span>';
      case 'submitting': return '<span class="pill pill-blue">提交核对中…</span>';
      case 'available': return seatBadgeHtml(liveInfo.seats);
      case 'full': return seatBadgeHtml(liveInfo.seats);
      case 'matched': return '<span class="pill pill-blue">预检就绪</span>';
      case 'skipped': return '<span class="pill pill-muted">互斥组跳过</span>';
      case 'missing': return '<span class="pill pill-muted">暂未出现</span>';
      default: return '<span class="pill pill-muted">监测中</span>';
    }
  }

  function renderAll() {
    if (!state.snapshot) return;
    const accounts = state.snapshot.accounts || [];
    if (!accounts.some(a => a.name === state.currentAccount)) {
      state.currentAccount = accounts[0] ? accounts[0].name : '';
    }
    const acc = getAccount(state.currentAccount);
    if (!acc) return;
    const task = getTask(acc.name);

    renderHeader(accounts, acc, task);
    renderAlerts(acc, task);
    renderLoginCard(acc, task);
    renderTargets(acc, task);
    renderControlDock(accounts, acc, task);
    renderAccountTabs(accounts);
    renderMetrics(acc, task);
    renderLogs();
  }

  function renderHeader(accounts, acc, task) {
    const sel = $('account-select');
    const prev = sel.value;
    sel.innerHTML = accounts.map(a => '<option value="' + esc(a.name) + '">' + esc(a.name) + '</option>').join('');
    sel.value = acc.name;
    if (prev && prev !== acc.name) sel.value = acc.name;

    const pill = $('header-session-pill');
    const txt = $('header-session-text');
    const loginBtn = $('btn-top-login');
    if (task && task.status === 'logging_in') {
      pill.className = 'pill pill-blue';
      txt.textContent = '浏览器登录中…';
      loginBtn.disabled = true;
    } else if (acc.loggedIn && acc.hasChoosed) {
      pill.className = 'pill pill-green';
      txt.textContent = '已登录 · 可选课';
      loginBtn.textContent = '重新登录';
      loginBtn.disabled = isTaskActive(task);
    } else if (acc.loggedIn) {
      pill.className = 'pill pill-amber';
      txt.textContent = '缺已选课表';
      loginBtn.textContent = '重新登录';
      loginBtn.disabled = isTaskActive(task);
    } else {
      pill.className = 'pill pill-muted';
      txt.textContent = '未登录';
      loginBtn.textContent = '登录教务';
      loginBtn.disabled = isTaskActive(task);
    }

    const schedPill = $('header-schedule-pill');
    const sAt = acc.settings.startAt || '';
    const eAt = acc.settings.stopAt || '';
    if (sAt || eAt) {
      schedPill.classList.remove('hidden');
      const startExp = sAt && isStartExpired(sAt);
      const stopExp = eAt && isStartExpired(eAt);
      const badOrder = sAt && eAt && parseStartLocal(eAt) <= parseStartLocal(sAt);
      const invalid = startExp || stopExp || badOrder;
      schedPill.className = 'pill ' + (invalid ? 'pill-red' : 'pill-amber') + ' clickable';
      $('header-schedule-text').textContent = invalid
        ? ('定时无效/过期 · 点此调整')
        : ('定时 ' + formatCompactRange(sAt, eAt));
    } else {
      schedPill.classList.add('hidden');
    }
  }

  function renderAlerts(acc, task) {
    const area = $('alert-area');
    const banners = [];

    if (acc.pending) {
      banners.push(
        '<div class="alert-banner danger">' +
          '<div><strong>有待核对提交记录：</strong>' + esc(acc.pending.at) + ' 提交过课程 <span class="mono">' +
          esc(acc.pending.kch || acc.pending.kch_id) + '</span>（教学班 <span class="mono">' + esc(acc.pending.jxb_id) +
          '</span>）。为防重复选课，实跑前请先在学校官网核实。</div>' +
          '<button class="btn btn-sm btn-danger" data-action="open-pending">核对并解除</button>' +
        '</div>'
      );
    }
    if (acc.loggedIn && !acc.hasChoosed) {
      banners.push(
        '<div class="alert-banner">' +
          '<div><strong>缺少已选课表模板：</strong>当前仅可查课和只读预检，无法启动自动选课。请重新登录并在选课页点击一次「已选课程」。</div>' +
          '<button class="btn btn-sm btn-outline" data-action="login-now">重新登录</button>' +
        '</div>'
      );
    }
    if (acc.locked && !isTaskActive(task)) {
      if (acc.lockAlive) {
        banners.push(
          '<div class="alert-banner">' +
            '<div><strong>检测到外部运行锁：</strong>账号 ' + esc(acc.name) + ' 正被进程 PID ' + esc(acc.lockPid) + ' 占用，请勿同时启动多个实例。</div>' +
          '</div>'
        );
      } else {
        banners.push(
          '<div class="alert-banner">' +
            '<div><strong>发现异常退出残留锁：</strong>上次任务可能意外中断（PID ' + esc(acc.lockPid || '未知') + ' 已结束），清理后即可恢复操作。</div>' +
            '<button class="btn btn-sm btn-outline" data-action="unlock-stale">清理残留锁</button>' +
          '</div>'
        );
      }
    }
    if (acc.sessionCorrupted) {
      banners.push(
        '<div class="alert-banner danger">' +
          '<div><strong>本地加密会话损坏或非本机创建：</strong>请重新登录教务生成新的本机加密会话。</div>' +
          '<button class="btn btn-sm btn-outline" data-action="login-now">重新登录</button>' +
        '</div>'
      );
    }

    if (!banners.length) {
      area.classList.add('hidden');
      area.innerHTML = '';
    } else {
      area.classList.remove('hidden');
      area.innerHTML = banners.join('');
    }
  }

  function renderLoginCard(acc, task) {
    const card = $('login-card');
    const loggingIn = task && task.status === 'logging_in';

    if (acc.loggedIn && acc.hasChoosed && !loggingIn) {
      const capTime = formatTimeShort(acc.capturedAt);
      const tabNames = (acc.tabs || []).map(t => t.name).filter(Boolean);
      const tabText = tabNames.length ? ('分类：' + tabNames.join(' / ')) : '已选课表可正常回读验证';
      card.innerHTML =
        '<div class="login-ready-bar">' +
          '<div class="login-ready-left">' +
            '<span class="check-circle">✓</span>' +
            '<div class="login-ready-text"><strong>第 1 步已完成 · 账号 ' + esc(acc.name) + ' 会话就绪</strong>' +
              '<span>' + (capTime ? '登录于 ' + esc(capTime) + ' · ' : '') + esc(tabText) + '</span>' +
            '</div>' +
          '</div>' +
          '<button class="btn btn-xs btn-ghost" data-action="login-now"' + (isTaskActive(task) ? ' disabled' : '') + '>重新登录</button>' +
        '</div>';
      return;
    }

    card.innerHTML =
      '<div class="login-hero">' +
        '<div class="login-hero-info">' +
          '<span class="step-badge">1</span>' +
          '<div>' +
            '<h3>' + (loggingIn ? '请在弹出的浏览器窗口中完成统一认证…' : '登录本校教务系统') + '</h3>' +
            '<p>' + (loggingIn
              ? '完成登录进入选课页后，如页面未显示已选课表请点一下「已选课程」，采集完成后窗口会自动关闭。'
              : '只在官方统一认证窗口本人登录，程序不保存密码；会话自动使用 Windows DPAPI 加密存本机。') + '</p>' +
          '</div>' +
        '</div>' +
        '<button class="btn btn-primary" data-action="login-now"' + (loggingIn || isTaskActive(task) ? ' disabled' : '') + '>' +
          (loggingIn ? '等待登录中…' : '打开浏览器登录') +
        '</button>' +
      '</div>';
  }

  function renderTargets(acc, task) {
    const list = acc.targets || [];
    const running = isTaskActive(task);
    $('target-count-badge').textContent = String(list.length);
    const box = $('targets-list');

    if (!list.length) {
      box.innerHTML =
        '<div class="empty-state">' +
          '<div class="empty-icon">📚</div>' +
          '<h4>还没有设置目标课程</h4>' +
          '<p>' + (acc.loggedIn
            ? '点下方按钮直接搜索全校可选课表并勾选具体教学班，不用手抄教学班 ID。'
            : '先完成第 1 步登录即可从课表一键挑选；也可点「手动填写」提前录入课程号或课名。') + '</p>' +
          '<button class="btn btn-soft" data-action="open-picker">+ 从可选课表挑选</button>' +
        '</div>';
      return;
    }

    const validStatuses = new Set(['searching', 'missing', 'full', 'available', 'submitting', 'confirmed', 'skipped', 'matched']);
    const states = (task && task.targetStates) || {};
    box.innerHTML = list.map((t, i) => {
      const live = states[i + 1] || null;
      const cls = live && validStatuses.has(live.status) ? ('status-' + live.status) : '';
      const chips = [];
      if (t.kklxmc) chips.push('<span class="tag tag-accent">' + esc(t.kklxmc) + '</span>');
      else if (t.kklxdm) {
        const matchedTab = (acc.tabs || []).find(x => String(x.kklxdm) === String(t.kklxdm) || String(x.id) === String(t.kklxdm));
        chips.push('<span class="tag tag-accent">' + esc(matchedTab ? matchedTab.name : ('分类 ' + t.kklxdm)) + '</span>');
      }
      if (t.kch) chips.push('<span class="tag mono">课程号 ' + esc(t.kch) + '</span>');
      if (t.jxbmc) chips.push('<span class="tag">' + esc(t.jxbmc) + '</span>');
      if (t.teacher || (live && live.teacher && live.teacher !== '教师未提供')) {
        chips.push('<span class="tag">教师 ' + esc(t.teacher || live.teacher) + '</span>');
      }
      if (live && live.time) chips.push('<span class="tag">' + esc(live.time) + '</span>');
      if (t.jxb) chips.push('<span class="tag mono" title="' + esc(t.jxb) + '">ID ' + esc(String(t.jxb).slice(0, 10)) + '…</span>');
      if (t.group) chips.push('<span class="tag tag-accent">互斥组 ' + esc(t.group) + '</span>');
      if (t.priority) chips.push('<span class="tag tag-accent">优先级 ' + esc(t.priority) + '</span>');

      const noteLine = live && live.note ? '<div class="tag-note">' + esc(live.note) + (live.event ? ' · ' + esc(live.event) : '') + '</div>' : '';

      return (
        '<div class="target-item ' + cls + '">' +
          '<div class="target-top">' +
            '<div class="target-title-wrap">' +
              '<span class="target-idx mono">#' + (i + 1) + '</span>' +
              '<span class="target-title">' + esc(targetDisplayTitle(t, live)) + '</span>' +
            '</div>' +
            '<div class="target-right">' +
              targetStatusBadge(live) +
              '<button class="micro-btn" data-action="edit-target" data-idx="' + i + '"' + (running ? ' disabled' : '') + '>编辑</button>' +
              '<button class="micro-btn danger" data-action="del-target" data-idx="' + i + '"' + (running ? ' disabled' : '') + '>删除</button>' +
            '</div>' +
          '</div>' +
          '<div class="target-meta">' + chips.join('') + '</div>' +
          noteLine +
        '</div>'
      );
    }).join('');
  }

  function renderControlDock(accounts, acc, task) {
    const chip = $('btn-schedule');
    const chipLabel = $('schedule-chip-label');
    const sAt = acc.settings.startAt || '';
    const eAt = acc.settings.stopAt || '';
    if (sAt || eAt) {
      const invalid = (sAt && isStartExpired(sAt)) || (eAt && isStartExpired(eAt)) || (sAt && eAt && parseStartLocal(eAt) <= parseStartLocal(sAt));
      chip.classList.add('active');
      chip.classList.toggle('text-danger', invalid);
      if (invalid) {
        chipLabel.textContent = '定时已过期或无效（点此修改/清空）';
      } else if (sAt && eAt) {
        chipLabel.textContent = '定时：' + formatCompactRange(sAt, eAt);
      } else if (sAt) {
        chipLabel.textContent = '定时开始：' + sAt.slice(5) + ' · 手动结束';
      } else {
        chipLabel.textContent = '立即开始 · 定时结束：' + eAt.slice(5);
      }
    } else {
      chip.classList.remove('active', 'text-danger');
      chipLabel.textContent = '立即开始 · 手动结束（点此设定时）';
    }

    const allWrap = $('all-accounts-wrap');
    const chkAll = $('chk-all-accounts');
    if (accounts.length > 1) {
      allWrap.classList.remove('hidden');
      $('all-accounts-label').textContent = '全部账号并行（' + accounts.length + ' 个）';
      chkAll.checked = state.allAccountsMode;
    } else {
      allWrap.classList.add('hidden');
      state.allAccountsMode = false;
    }

    const active = state.allAccountsMode ? anyAccountActive() : isTaskActive(task);
    const checkBtn = $('btn-check');
    const liveBtn = $('btn-live-toggle');

    checkBtn.disabled = isTaskActive(task) || !acc.targets.length || !acc.loggedIn;

    if (active) {
      liveBtn.className = 'btn btn-danger btn-lg flex-1';
      liveBtn.textContent = state.allAccountsMode ? '■ 停止全部账号' : '■ 停止选课';
      liveBtn.disabled = false;
    } else {
      liveBtn.className = 'btn btn-primary btn-lg flex-1';
      liveBtn.textContent = state.allAccountsMode ? '开始全部账号并行选课' : '开始自动选课';
      liveBtn.disabled = !state.allAccountsMode && (!acc.targets.length || !acc.loggedIn || !acc.hasChoosed);
    }
  }

  function renderAccountTabs(accounts) {
    const bar = $('account-tabs');
    if (accounts.length <= 1) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = accounts.map(a => {
      const t = getTask(a.name);
      let dot = '';
      if (t && ['running', 'checking', 'logging_in', 'waiting_start'].includes(t.status)) dot = 'running';
      else if (t && t.status === 'backing_off') dot = 'warn';
      else if (t && t.status === 'done') dot = 'done';
      else if (t && t.status === 'error') dot = 'error';
      return '<button class="account-tab' + (a.name === state.currentAccount ? ' active' : '') + '" data-tab-acc="' + esc(a.name) + '">' +
        '<span class="tab-dot ' + dot + '"></span>' + esc(a.name) + '</button>';
    }).join('');
  }

  function renderMetrics(acc, task) {
    const stEl = $('metric-status');
    const stSub = $('metric-status-sub');
    const status = task ? task.status : 'idle';

    let label = '待命中';
    let cls = '';
    let sub = acc.loggedIn ? (acc.targets.length ? '已就绪，可先预检或开始选课' : '请先添加目标课程') : '请先完成第 1 步登录';

    if (status === 'logging_in') {
      label = '登录中'; cls = 'running'; sub = '等待浏览器统一认证完成';
    } else if (status === 'checking') {
      label = '只读核对中'; cls = 'running'; sub = task.message || '正在检查课表与教学班';
    } else if (status === 'waiting_start') {
      label = task.startAtMs ? ('倒计时 ' + formatCountdown(task.startAtMs)) : '等待定时';
      cls = 'warn';
      sub = '将于 ' + (task.startAt || '') + ' 开始' + (task.stopAt ? (' · ' + task.stopAt.slice(5, 16) + ' 结束') : '');
    } else if (status === 'running') {
      label = '持续监测中'; cls = 'running';
      sub = task.stopAtMs
        ? ('将于 ' + (task.stopAt || '').slice(11) + ' 自动结束（剩余 ' + formatCountdown(task.stopAtMs) + '）')
        : (task.message || '有余量立即提交，持续至选上或手动停止');
    } else if (status === 'backing_off') {
      label = task.backoffUntil ? ('退避 ' + formatCountdown(task.backoffUntil)) : '退避等待中';
      cls = 'warn';
      sub = task.backoffReason === 'rate_limit' ? '学校限流，自动等待后恢复' : '临时异常，自动等待后恢复';
    } else if (status === 'done') {
      label = '已完成'; cls = 'done'; sub = task.message || '任务已结束';
    } else if (status === 'stopped') {
      label = '已停止'; cls = ''; sub = '已安全释放运行锁';
    } else if (status === 'error') {
      label = '异常停止'; cls = 'error'; sub = task.error || task.message || '请查看下方动态';
    }

    stEl.className = 'metric-value ' + cls;
    stEl.textContent = label;
    stSub.textContent = sub;

    $('metric-cycle').textContent = (task ? task.cycle : 0) + ' 轮';
    $('metric-cycle-sub').textContent = task && task.lastCycleAt
      ? ('最近 ' + formatTimeShort(new Date(task.lastCycleAt).toISOString()) + ' · 课表 ' + task.catalogCount + ' 条')
      : '尚未开始轮询';

    const totalTargets = (acc.targets || []).length;
    const confirmedCount = Object.values((task && task.targetStates) || {})
      .filter(s => s && (s.status === 'confirmed' || s.status === 'skipped')).length;
    $('metric-progress').textContent = confirmedCount + ' / ' + totalTargets;
    $('metric-progress-sub').textContent = totalTargets ? '官方课表已确认 / 总目标' : '尚未添加目标';

    const sec = (acc.settings.watchIntervalMs || 1000) / 1000;
    $('metric-quota').textContent = sec + 's / 轮';
    $('metric-quota-sub').textContent = task && task.quota
      ? ('当前窗口已请求 ' + task.quota.used + ' / ' + task.quota.limit)
      : ('单账号 15 分钟上限 900 次');
  }

  function renderLogs() {
    const feed = $('log-feed');
    const allLogs = (state.snapshot && state.snapshot.logs) || [];
    const multi = state.snapshot && state.snapshot.accounts.length > 1;
    const filtered = allLogs.filter(item => {
      if (state.logFilter === 'key' && !item.key) return false;
      if (!state.allAccountsMode && item.account && item.account !== state.currentAccount) return false;
      return true;
    });

    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
    if (!filtered.length) {
      feed.innerHTML = '<div class="log-empty">暂无运行动态。登录、检查或开始选课后，关键进展会实时显示在这里。</div>';
      return;
    }

    feed.innerHTML = filtered.map(item =>
      '<div class="log-row lvl-' + esc(item.level) + '">' +
        '<span class="log-time mono">' + esc(item.time) + '</span>' +
        (multi && item.account ? '<span class="log-acc">' + esc(item.account) + '</span>' : '') +
        '<span class="log-text">' + esc(item.text) + '</span>' +
      '</div>'
    ).join('');

    if (nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  async function refreshState() {
    state.snapshot = await api('GET', '/api/state');
    renderAll();
  }

  function connectSse() {
    const es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
    es.addEventListener('log', e => {
      if (!state.snapshot) return;
      const entry = JSON.parse(e.data);
      if (state.snapshot.logs.some(x => x.id === entry.id)) return;
      state.snapshot.logs.push(entry);
      if (state.snapshot.logs.length > 260) state.snapshot.logs.shift();
      renderLogs();
    });
    es.addEventListener('task', e => {
      if (!state.snapshot) return;
      const t = JSON.parse(e.data);
      const prev = state.snapshot.tasks[t.account];
      state.snapshot.tasks[t.account] = t;
      if (t.mode === 'login' && t.status === 'done' && (!prev || prev.status !== 'done')) {
        if (state.pickerAccount === t.account) {
          state.pickerCourses = [];
          state.pickerSections.clear();
          state.pickerExpanded.clear();
        }
      }
      renderAll();
    });
    es.addEventListener('state_dirty', () => {
      refreshState().catch(() => {});
    });
    es.onerror = () => {
      // EventSource reconnects automatically
    };
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  // 课表挑选弹窗逻辑
  async function openCoursePicker(forceRefresh = false) {
    const acc = getAccount(state.currentAccount);
    if (!acc) return;
    if (!acc.loggedIn) {
      toast('请先完成第 1 步登录，再从课表挑选课程。', 'warn');
      return;
    }
    openModal('modal-picker');
    $('picker-search').value = '';
    clearPickerServerSearch(false);
    if (!forceRefresh && state.pickerCourses.length && state.pickerAccount === acc.name) {
      renderPickerCategories();
      renderPickerList();
      return;
    }
    await loadPickerCourses(acc.name, forceRefresh);
  }

  function clearPickerServerSearch(rerender = true) {
    if (state.pickerSearchTimer) {
      clearTimeout(state.pickerSearchTimer);
      state.pickerSearchTimer = null;
    }
    state.pickerSearchSeq++;
    state.pickerServerQuery = '';
    state.pickerServerCourses = null;
    state.pickerSearching = false;
    $('picker-search-banner').classList.add('hidden');
    if (rerender) {
      renderPickerCategories();
      renderPickerList();
    }
  }

  async function runPickerServerSearch(rawKeyword) {
    const keyword = String(rawKeyword || $('picker-search').value || '').trim();
    if (!keyword) {
      clearPickerServerSearch(true);
      return;
    }
    const accName = state.currentAccount;
    const seq = ++state.pickerSearchSeq;
    state.pickerSearching = true;
    state.pickerServerQuery = keyword;
    renderPickerSearchBanner();
    $('picker-body').innerHTML = '<div class="empty-state"><p>正在教务服务端检索「' + esc(keyword) + '」（含教师、课程名、教室）…</p></div>';
    try {
      const res = await api('GET', '/api/accounts/' + encodeURIComponent(accName) + '/courses?q=' + encodeURIComponent(keyword));
      if (seq !== state.pickerSearchSeq) return;
      state.pickerServerCourses = res.courses || [];
      if (Array.isArray(res.tabs) && res.tabs.length) state.pickerTabs = res.tabs;
      state.pickerSearching = false;
      renderPickerSearchBanner();
      renderPickerCategories();
      renderPickerList();
    } catch (e) {
      if (seq !== state.pickerSearchSeq) return;
      state.pickerSearching = false;
      state.pickerServerCourses = [];
      renderPickerSearchBanner();
      $('picker-body').innerHTML = '<div class="empty-state"><h4>教务检索失败</h4><p>' + esc(e.message) + '</p></div>';
    }
  }

  function renderPickerSearchBanner() {
    const banner = $('picker-search-banner');
    if (!state.pickerServerQuery) {
      banner.classList.add('hidden');
      banner.innerHTML = '';
      return;
    }
    banner.classList.remove('hidden');
    if (state.pickerSearching) {
      banner.innerHTML = '<span>正在按「<strong>' + esc(state.pickerServerQuery) + '</strong>」向教务服务端检索（支持教师姓名/工号/课程/教室）…</span>';
      return;
    }
    const cnt = (state.pickerServerCourses || []).length;
    banner.innerHTML =
      '<span>教务全库检索「<strong>' + esc(state.pickerServerQuery) + '</strong>」：命中 <strong>' + cnt + '</strong> 门课程</span>' +
      '<button type="button" id="btn-exit-server-search" class="link-btn">返回全部课表</button>';
  }

  async function loadPickerCourses(accName, refresh) {
    clearPickerServerSearch(false);
    state.pickerLoading = true;
    state.pickerAccount = accName;
    state.pickerCategory = 'all';
    state.pickerSections.clear();
    state.pickerExpanded.clear();
    $('picker-body').innerHTML = '<div class="empty-state"><p>正在读取可选课表…</p></div>';
    try {
      const res = await api('GET', '/api/accounts/' + encodeURIComponent(accName) + '/courses?refresh=' + (refresh ? '1' : '0'));
      state.pickerCourses = res.courses || [];
      state.pickerTabs = res.tabs || [];
      state.pickerCachedAt = res.cachedAt || null;
      const totalInfo = res.totalRows && res.totalRows !== res.count
        ? ('共 ' + res.count + ' 门课程（' + res.totalRows + ' 个教学班）')
        : ('共 ' + res.count + ' 门可选课程');
      $('picker-subtitle').textContent = totalInfo +
        (res.cachedAt ? (' · 同步于 ' + formatTimeShort(res.cachedAt)) : '') + ' · 点开查看实时余量与教师';
      renderPickerCategories();
      renderPickerList();
    } catch (e) {
      $('picker-body').innerHTML = '<div class="empty-state"><h4>拉取课表失败</h4><p>' + esc(e.message) + '</p></div>';
    } finally {
      state.pickerLoading = false;
    }
  }

  function courseCategoryKey(c) {
    return c.kklxmc || (c.kklxdm ? ('分类 ' + c.kklxdm) : '默认分类');
  }

  function activePickerSource() {
    return state.pickerServerCourses !== null ? state.pickerServerCourses : state.pickerCourses;
  }

  function renderPickerCategories() {
    const bar = $('picker-category-bar');
    const source = activePickerSource();
    const counts = new Map();
    for (const t of state.pickerTabs || []) {
      if (t.name) counts.set(t.name, 0);
    }
    for (const c of source || []) {
      const label = courseCategoryKey(c);
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    const cats = [...counts.entries()];
    if (!cats.length) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const pills = [
      '<button type="button" class="cat-pill' + (state.pickerCategory === 'all' ? ' active' : '') + '" data-cat="all">全部分类 (' + source.length + ')</button>'
    ];
    for (const [name, cnt] of cats) {
      pills.push('<button type="button" class="cat-pill' + (state.pickerCategory === name ? ' active' : '') + '" data-cat="' + esc(name) + '">' + esc(name) + ' (' + cnt + ')</button>');
    }
    if (cats.length <= 1) {
      pills.push('<span class="cat-hint">如需主修/微专业等其他分类，点主界面「重新登录」自动同步当前开放分类</span>');
    }
    bar.innerHTML = pills.join('');
  }

  function isTargetAdded(acc, sec) {
    return (acc.targets || []).some(t =>
      (sec.jxb_id && String(t.jxb || '').toUpperCase() === String(sec.jxb_id).toUpperCase()) ||
      (!sec.jxb_id && sec.kch && String(t.kch || '') === String(sec.kch))
    );
  }

  function filterLocalPickerCourses(q) {
    return state.pickerCourses.filter(c => {
      if (state.pickerCategory !== 'all' && courseCategoryKey(c) !== state.pickerCategory) return false;
      if (!q) return true;
      const hay = [c.kcmc, c.kch, c.kklxmc, c.jxbmc, (c.jxbmcList || []).join(' '), c.teacher, c.sksj, c.jxdd].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderPickerList() {
    const acc = getAccount(state.currentAccount);
    const q = $('picker-search').value.trim().toLowerCase();
    const isServerMode = state.pickerServerCourses !== null;
    const list = isServerMode
      ? state.pickerServerCourses.filter(c => state.pickerCategory === 'all' || courseCategoryKey(c) === state.pickerCategory)
      : filterLocalPickerCourses(q);

    $('picker-footer-info').textContent = '显示 ' + Math.min(list.length, 150) + ' / ' + list.length + ' 条匹配课程';
    const body = $('picker-body');
    if (!list.length) {
      if (isServerMode) {
        body.innerHTML = '<div class="empty-state"><p>教务服务端未找到与「' + esc(state.pickerServerQuery) + '」匹配的课程。</p></div>';
      } else if (q) {
        body.innerHTML = '<div class="empty-state"><p>本地课表名里未匹配到「' + esc(q) + '」，正在自动按教师/教室查教务全库，或点右侧「搜教师/全库」按钮。</p></div>';
      } else {
        body.innerHTML = '<div class="empty-state"><p>当前分类下暂无可选课程，可切换上方分类或点「刷新全部」。</p></div>';
      }
      return;
    }

    body.innerHTML = list.slice(0, 150).map(c => {
      const expanded = state.pickerExpanded.has(c.key);
      const secState = state.pickerSections.get(c.key);
      let panelHtml = '';
      if (expanded) {
        if (!secState || secState.loading) {
          panelHtml = '<div class="section-panel"><span class="muted-text">正在加载实时教学班与余量…</span></div>';
        } else if (secState.error) {
          panelHtml = '<div class="section-panel"><span class="text-danger">' + esc(secState.error) + '</span></div>';
        } else if (!secState.sections.length) {
          panelHtml = '<div class="section-panel"><span class="muted-text">' + esc(secState.message || '当前无可选教学班') + '</span></div>';
        } else {
          panelHtml = '<div class="section-panel">' + secState.sections.map((s, si) => {
            const added = isTargetAdded(acc, s);
            return (
              '<div class="section-row">' +
                '<div class="section-info">' +
                  '<div class="section-title">' +
                    '<span>' + esc(s.jxbmc || ('教学班 ' + (si + 1))) + '</span>' +
                    seatBadgeHtml(s.seats) +
                    (s.restriction ? '<span class="pill pill-red">' + esc(s.restriction) + '</span>' : '') +
                  '</div>' +
                  '<div class="section-sub">' +
                    '教师：' + esc(s.teacher || '未提供') +
                    ' · 时间：' + esc(s.sksj || '未提供') +
                    (s.jxdd ? (' · 地点：' + esc(s.jxdd)) : '') +
                  '</div>' +
                '</div>' +
                '<button class="btn btn-sm ' + (added ? 'btn-ghost' : 'btn-primary') + '" data-pick-key="' + esc(c.key) + '" data-pick-si="' + si + '"' + (added ? ' disabled' : '') + '>' +
                  (added ? '✓ 已在目标' : '+ 设为目标') +
                '</button>' +
              '</div>'
            );
          }).join('') + '</div>';
        }
      }

      return (
        '<div class="course-card">' +
          '<div class="course-row">' +
            '<div class="course-main">' +
              '<div class="course-name">' +
                '<span>' + esc(c.kcmc || c.kch) + '</span>' +
                (c.kklxmc ? '<span class="tag tag-accent">' + esc(c.kklxmc) + '</span>' : '') +
                '<span class="tag mono">' + esc(c.kch) + '</span>' +
                (c.xf ? '<span class="tag">' + esc(c.xf) + ' 学分</span>' : '') +
                (c.sectionCount > 1 ? '<span class="tag">' + esc(c.sectionCount) + ' 个教学班</span>' : '') +
              '</div>' +
              '<div class="course-sub">' +
                (c.teacher ? '<span>教师：' + esc(c.teacher) + '</span>' : '') +
                (c.sksj ? '<span>' + esc(c.sksj) + '</span>' : '') +
                (c.jxdd ? '<span>' + esc(c.jxdd) + '</span>' : '') +
              '</div>' +
            '</div>' +
            '<button class="btn btn-sm ' + (expanded ? 'btn-ghost' : 'btn-soft') + '" data-expand-key="' + esc(c.key) + '">' +
              (expanded ? '收起' : '查看教学班') +
            '</button>' +
          '</div>' +
          panelHtml +
        '</div>'
      );
    }).join('');
  }

  async function toggleCourseExpand(key, forceReload = false) {
    if (!forceReload && state.pickerExpanded.has(key)) {
      state.pickerExpanded.delete(key);
      renderPickerList();
      return;
    }
    state.pickerExpanded.add(key);
    state.pickerSections.set(key, { loading: true, sections: [] });
    renderPickerList();
    try {
      const res = await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/course-detail', { courseKey: key });
      state.pickerSections.set(key, { loading: false, sections: res.sections || [], message: res.message || '' });
    } catch (e) {
      state.pickerSections.set(key, { loading: false, error: e.message || '加载失败', sections: [] });
    }
    renderPickerList();
  }

  async function pickSectionAsTarget(key, secIdx) {
    const secState = state.pickerSections.get(key);
    const sec = secState && secState.sections[secIdx];
    if (!sec) return;
    const payload = {
      kch: sec.kch,
      kw: sec.kcmc,
      jxbmc: sec.jxbmc,
      jxb: sec.jxb_id
    };
    if (sec.kklxdm) payload.kklxdm = sec.kklxdm;
    if (sec.kklxmc) payload.kklxmc = sec.kklxmc;
    if (sec.teacher && !/未提供/.test(sec.teacher)) {
      const firstTeacher = sec.teacher.split('、')[0].replace(/\([^()]*\)$/, '').trim();
      if (firstTeacher) payload.teacher = firstTeacher;
    }
    try {
      const res = await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/targets', payload);
      state.snapshot = res.state;
      renderAll();
      renderPickerList();
      toast('已加入目标：' + (sec.kcmc || sec.kch), 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  // 手动添加/编辑目标弹窗
  function openTargetModal(index = -1) {
    state.editingTargetIndex = index;
    const acc = getAccount(state.currentAccount);
    const item = index >= 0 && acc ? acc.targets[index] : null;
    $('modal-target-title').textContent = item ? '编辑目标课程' : '手动添加目标课程';
    $('tf-kch').value = item?.kch || '';
    $('tf-kw').value = item?.kw || '';
    $('tf-teacher').value = item?.teacher || '';
    $('tf-jxbmc').value = item?.jxbmc || '';
    $('tf-jxb').value = item?.jxb || '';
    $('tf-priority').value = item?.priority ?? '';
    $('tf-group').value = item?.group || '';
    $('tf-njdm').value = item?.njdm_id || '';

    const sel = $('tf-kklx');
    const tabs = (acc && acc.tabs) || [];
    const opts = ['<option value="">自动（全部开放分类中查找）</option>'];
    const seenCodes = new Set();
    for (const t of tabs) {
      if (!t.kklxdm || seenCodes.has(t.kklxdm)) continue;
      seenCodes.add(t.kklxdm);
      opts.push('<option value="' + esc(t.kklxdm) + '" data-name="' + esc(t.name) + '">' + esc(t.name) + '</option>');
    }
    if (item && item.kklxdm && !seenCodes.has(String(item.kklxdm))) {
      opts.push('<option value="' + esc(item.kklxdm) + '" data-name="' + esc(item.kklxmc || '') + '">' + esc(item.kklxmc || ('分类 ' + item.kklxdm)) + '</option>');
    }
    sel.innerHTML = opts.join('');
    sel.value = item?.kklxdm || '';

    openModal('modal-target');
    $('tf-kch').focus();
  }

  // 高级设置抽屉
  function openSettingsDrawer() {
    const acc = getAccount(state.currentAccount);
    if (!acc) return;
    const s = acc.settings;
    $('settings-account-sub').textContent = '当前生效账号：' + acc.name;
    $('st-watch-interval').value = (s.watchIntervalMs || 1000) / 1000;
    $('st-wait').value = (s.effectiveWaitMs || 60000) / 1000;
    $('st-rate-backoff').value = (s.watchRateLimitBackoffMs || 300000) / 1000;
    $('st-html-backoff').value = (s.watchHtmlBackoffMs || 60000) / 1000;
    $('st-notify').checked = s.notify !== false;
    $('st-origin').value = state.snapshot.origin;
    const configuredCats = Array.isArray(s.kklxdm)
      ? s.kklxdm.map(String)
      : String(s.kklxdm || '').split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
    $('st-kklxdm').value = configuredCats.join(',');
    $('st-gnmkdm').value = s.gnmkdm || 'N253512';
    $('st-browser').value = s.browserPath || '';
    $('st-data-dir').textContent = '数据与配置目录：' + state.snapshot.dataDir;
    $('settings-version').textContent = 'v' + state.snapshot.version;
    $('btn-delete-account').disabled = (state.snapshot.accounts || []).length <= 1;

    const catBox = $('st-categories-box');
    const tabs = acc.tabs || [];
    if (!tabs.length) {
      catBox.innerHTML = '<span class="muted-text">登录后会自动识别本校当前开放的主修课程、通识选修课、微专业等全部分类。</span>';
    } else {
      catBox.innerHTML = tabs.map(t => {
        const checked = !configuredCats.length || configuredCats.includes(t.id) || configuredCats.includes(t.kklxdm);
        return '<label class="cat-check-item"><input type="checkbox" class="st-cat-chk" value="' + esc(t.id || t.kklxdm) + '"' + (checked ? ' checked' : '') + '><span>' + esc(t.name) + '</span></label>';
      }).join('');
    }
    openModal('drawer-settings');
  }

  function updateScheduleModalBadges() {
    const sv = $('schedule-start-input').value;
    const ev = $('schedule-stop-input').value;
    $('sched-start-badge').textContent = sv ? '已设定' : '立即开始';
    $('btn-clear-start').classList.toggle('hidden', !sv);
    $('sched-stop-badge').textContent = ev ? '到点自动停止' : '一直运行至手动停止';
    $('btn-clear-stop').classList.toggle('hidden', !ev);
  }

  function openScheduleModal() {
    const acc = getAccount(state.currentAccount);
    if (!acc) return;
    $('schedule-start-input').value = toDatetimeLocalValue(acc.settings.startAt || '');
    $('schedule-stop-input').value = toDatetimeLocalValue(acc.settings.stopAt || '');
    updateScheduleModalBadges();
    openModal('modal-schedule');
  }

  function openConfirmLiveModal() {
    const accounts = state.snapshot.accounts || [];
    const targetAccs = state.allAccountsMode ? accounts : [getAccount(state.currentAccount)].filter(Boolean);
    state.confirmAllMode = state.allAccountsMode;

    const rows = targetAccs.map(a => {
      const tSummary = (a.targets || []).map(t => t.kw || t.kch || t.jxbmc || t.jxb).join('、') || '（无目标）';
      const issues = [];
      if (!a.loggedIn) issues.push('未登录');
      else if (!a.hasChoosed) issues.push('缺已选课表');
      if (!a.targets || !a.targets.length) issues.push('无目标');
      if (a.settings.startAt && isStartExpired(a.settings.startAt)) issues.push('开始定时已过期');
      if (a.settings.stopAt && isStartExpired(a.settings.stopAt)) issues.push('结束定时已过期');
      if (a.settings.startAt && a.settings.stopAt && parseStartLocal(a.settings.stopAt) <= parseStartLocal(a.settings.startAt)) issues.push('结束早于开始');
      const schedParts = [];
      if (a.settings.startAt) schedParts.push('开始 ' + a.settings.startAt.slice(5));
      if (a.settings.stopAt) schedParts.push('结束 ' + a.settings.stopAt.slice(5));
      else schedParts.push('持续至选上或手动停');
      const badge = issues.length
        ? (' <span class="pill pill-red">' + esc(issues.join(' / ')) + '</span>')
        : ' <span class="pill pill-green">就绪</span>';
      return '<div class="confirm-item"><strong>' + esc(a.name) + '</strong>' + badge + '：' + esc(tSummary) +
        '<div class="muted-text" style="margin-top:2px">' + esc(schedParts.join(' · ')) + '</div></div>';
    }).join('');

    $('confirm-live-body').innerHTML =
      '<div class="confirm-list">' + rows + '</div>' +
      '<div class="notice-warn">' +
        '<strong>请确认：</strong>系统将按设定间隔持续监测回流、扩容与现有余量；一旦检测到可用名额将立即提交，并只以官方课表回读确认结果。<strong>禁选期间请勿启动</strong>（可使用「先检查一遍」只读核对）。' +
      '</div>';
    openModal('modal-confirm-live');
  }

  function openPendingModal() {
    const acc = getAccount(state.currentAccount);
    if (!acc || !acc.pending) return;
    $('pending-detail-box').innerHTML =
      '<div><strong>账号：</strong>' + esc(acc.name) + '</div>' +
      '<div><strong>提交时间：</strong><span class="mono">' + esc(acc.pending.at) + '</span></div>' +
      '<div><strong>课程号：</strong><span class="mono">' + esc(acc.pending.kch || acc.pending.kch_id) + '</span></div>' +
      '<div><strong>教学班 ID：</strong><span class="mono">' + esc(acc.pending.jxb_id) + '</span></div>';
    $('pending-clear-input').value = '';
    openModal('modal-pending');
  }

  // 事件绑定
  $('account-select').addEventListener('change', e => {
    state.currentAccount = e.target.value;
    state.pickerCourses = [];
    state.pickerSections.clear();
    state.pickerExpanded.clear();
    renderAll();
  });

  $('btn-add-account').addEventListener('click', () => {
    $('new-account-name').value = '';
    openModal('modal-account');
    $('new-account-name').focus();
  });

  $('form-account').addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('new-account-name').value.trim();
    try {
      const res = await api('POST', '/api/accounts', { name });
      state.snapshot = res.state;
      state.currentAccount = res.name;
      closeModal('modal-account');
      renderAll();
      toast('已新增账号：' + res.name, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  async function triggerLogin() {
    try {
      await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/login');
      toast('正在打开浏览器，请在官方窗口完成登录', 'info');
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  $('btn-top-login').addEventListener('click', triggerLogin);
  $('header-schedule-pill').addEventListener('click', openScheduleModal);
  $('btn-schedule').addEventListener('click', openScheduleModal);
  $('btn-open-settings').addEventListener('click', openSettingsDrawer);
  $('btn-open-picker').addEventListener('click', () => openCoursePicker(false));
  $('btn-open-manual').addEventListener('click', () => openTargetModal(-1));

  $('chk-all-accounts').addEventListener('change', e => {
    state.allAccountsMode = e.target.checked;
    renderAll();
  });

  $('btn-check').addEventListener('click', async () => {
    try {
      await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/check');
      toast('已开始一轮只读核对（不会提交选课）', 'info');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('btn-live-toggle').addEventListener('click', async () => {
    const acc = getAccount(state.currentAccount);
    const task = acc ? getTask(acc.name) : null;
    const active = state.allAccountsMode ? anyAccountActive() : isTaskActive(task);
    if (active) {
      try {
        if (state.allAccountsMode) await api('POST', '/api/stop-all');
        else await api('POST', '/api/accounts/' + encodeURIComponent(acc.name) + '/stop');
        toast('已发送停止指令', 'warn');
      } catch (e) {
        toast(e.message, 'err');
      }
    } else {
      openConfirmLiveModal();
    }
  });

  $('btn-confirm-live-go').addEventListener('click', async () => {
    closeModal('modal-confirm-live');
    try {
      if (state.confirmAllMode) {
        await api('POST', '/api/start-all', { confirmLive: true });
        toast('已启动全部账号并行自动选课', 'ok');
      } else {
        await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/start', { confirmLive: true });
        toast('已启动自动选课', 'ok');
      }
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('form-target').addEventListener('submit', async e => {
    e.preventDefault();
    const kklxSel = $('tf-kklx');
    const selectedOpt = kklxSel.options[kklxSel.selectedIndex];
    const kklxdm = kklxSel.value.trim();
    const kklxmc = kklxdm && selectedOpt ? (selectedOpt.dataset.name || selectedOpt.textContent || '').trim() : '';
    const payload = {
      kch: $('tf-kch').value.trim(),
      kw: $('tf-kw').value.trim(),
      teacher: $('tf-teacher').value.trim(),
      jxbmc: $('tf-jxbmc').value.trim(),
      jxb: $('tf-jxb').value.trim(),
      kklxdm,
      kklxmc,
      priority: $('tf-priority').value.trim(),
      group: $('tf-group').value.trim(),
      njdm_id: $('tf-njdm').value.trim()
    };
    try {
      const base = '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/targets';
      const res = state.editingTargetIndex >= 0
        ? await api('PUT', base + '/' + state.editingTargetIndex, payload)
        : await api('POST', base, payload);
      state.snapshot = res.state;
      closeModal('modal-target');
      renderAll();
      toast(state.editingTargetIndex >= 0 ? '目标已更新' : '目标已添加', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('btn-picker-refresh').addEventListener('click', () => {
    $('picker-search').value = '';
    loadPickerCourses(state.currentAccount, true);
  });

  $('btn-picker-search').addEventListener('click', () => {
    if (state.pickerSearchTimer) { clearTimeout(state.pickerSearchTimer); state.pickerSearchTimer = null; }
    runPickerServerSearch($('picker-search').value);
  });

  $('picker-search').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.pickerSearchTimer) { clearTimeout(state.pickerSearchTimer); state.pickerSearchTimer = null; }
      runPickerServerSearch($('picker-search').value);
    }
  });

  $('picker-search').addEventListener('input', () => {
    if (state.pickerSearchTimer) { clearTimeout(state.pickerSearchTimer); state.pickerSearchTimer = null; }
    const val = $('picker-search').value.trim();
    if (!val) {
      clearPickerServerSearch(true);
      return;
    }
    if (state.pickerServerQuery && state.pickerServerQuery !== val) {
      state.pickerServerQuery = '';
      state.pickerServerCourses = null;
      state.pickerSearching = false;
      $('picker-search-banner').classList.add('hidden');
      renderPickerCategories();
    }
    renderPickerList();
    // If local course-name list has 0 matches (e.g. searching teacher "网络教师"), auto-trigger ZFSoft server filter_list search!
    if (!filterLocalPickerCourses(val.toLowerCase()).length) {
      state.pickerSearchTimer = setTimeout(() => {
        state.pickerSearchTimer = null;
        if ($('picker-search').value.trim() === val) {
          runPickerServerSearch(val);
        }
      }, 450);
    }
  });

  $('picker-search-banner').addEventListener('click', e => {
    if (e.target.id === 'btn-exit-server-search') {
      $('picker-search').value = '';
      clearPickerServerSearch(true);
    }
  });

  $('picker-category-bar').addEventListener('click', e => {
    const pill = e.target.closest('[data-cat]');
    if (!pill) return;
    state.pickerCategory = pill.dataset.cat;
    renderPickerCategories();
    renderPickerList();
  });

  $('picker-body').addEventListener('click', e => {
    const expandBtn = e.target.closest('[data-expand-key]');
    if (expandBtn) return toggleCourseExpand(expandBtn.dataset.expandKey);
    const pickBtn = e.target.closest('[data-pick-key]');
    if (pickBtn) return pickSectionAsTarget(pickBtn.dataset.pickKey, Number(pickBtn.dataset.pickSi));
  });

  // 定时选择器事件
  $('schedule-start-input').addEventListener('input', updateScheduleModalBadges);
  $('schedule-stop-input').addEventListener('input', updateScheduleModalBadges);

  $('btn-clear-start').addEventListener('click', () => {
    $('schedule-start-input').value = '';
    updateScheduleModalBadges();
  });

  $('btn-clear-stop').addEventListener('click', () => {
    $('schedule-stop-input').value = '';
    updateScheduleModalBadges();
  });

  document.querySelectorAll('[data-quick-start]').forEach(btn => {
    btn.addEventListener('click', () => {
      const d = new Date();
      const kind = btn.dataset.quickStart;
      if (kind === 'next-half') {
        if (d.getMinutes() < 30) d.setMinutes(30, 0, 0);
        else d.setHours(d.getHours() + 1, 0, 0, 0);
      } else if (kind === 'next-hour') {
        d.setHours(d.getHours() + 1, 0, 0, 0);
      } else if (kind === 'tomorrow-9') {
        d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
      } else if (kind === 'tomorrow-1230') {
        d.setDate(d.getDate() + 1); d.setHours(12, 30, 0, 0);
      }
      $('schedule-start-input').value = toDatetimeLocalValue(formatDateTimeLocal(d));
      updateScheduleModalBadges();
    });
  });

  document.querySelectorAll('[data-quick-stop]').forEach(btn => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.quickStop;
      if (kind === 'none') {
        $('schedule-stop-input').value = '';
        updateScheduleModalBadges();
        return;
      }
      const startStr = fromDatetimeLocalValue($('schedule-start-input').value);
      const startMs = parseStartLocal(startStr);
      const baseMs = Number.isFinite(startMs) && startMs > Date.now() ? startMs : Date.now();
      const addMs = kind === '30m' ? 30 * 60000 : (kind === '1h' ? 60 * 60000 : 120 * 60000);
      const d = new Date(baseMs + addMs);
      d.setSeconds(0, 0);
      $('schedule-stop-input').value = toDatetimeLocalValue(formatDateTimeLocal(d));
      updateScheduleModalBadges();
    });
  });

  $('btn-schedule-save').addEventListener('click', async () => {
    const startAt = fromDatetimeLocalValue($('schedule-start-input').value);
    const stopAt = fromDatetimeLocalValue($('schedule-stop-input').value);
    try {
      const res = await api('PUT', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/settings', { startAt, stopAt });
      state.snapshot = res.state;
      closeModal('modal-schedule');
      renderAll();
      toast((startAt || stopAt) ? ('定时已保存：' + formatCompactRange(startAt, stopAt)) : '已恢复为立即开始、手动结束', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('btn-schedule-clear').addEventListener('click', async () => {
    try {
      const res = await api('PUT', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/settings', { startAt: '', stopAt: '' });
      state.snapshot = res.state;
      closeModal('modal-schedule');
      renderAll();
      toast('已清空全部定时，将立即开始并一直运行至手动停止', 'info');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('form-settings').addEventListener('submit', async e => {
    e.preventDefault();
    const catChks = [...document.querySelectorAll('.st-cat-chk')];
    let kklxdmVal = $('st-kklxdm').value.trim();
    if (catChks.length) {
      const checkedVals = catChks.filter(c => c.checked).map(c => c.value);
      if (!checkedVals.length) {
        toast('请至少保留勾选一个选课分类。', 'warn');
        return;
      }
      // If all tabs checked and manual override untouched, save '' (auto-all)
      const acc = getAccount(state.currentAccount);
      const prevRaw = Array.isArray(acc.settings.kklxdm) ? acc.settings.kklxdm.join(',') : String(acc.settings.kklxdm || '');
      if (kklxdmVal === prevRaw) {
        kklxdmVal = checkedVals.length === catChks.length ? '' : checkedVals;
      }
    }
    const payload = {
      watchIntervalMs: Math.round(Number($('st-watch-interval').value) * 1000),
      effectiveWaitMs: Math.round(Number($('st-wait').value) * 1000),
      watchRateLimitBackoffMs: Math.round(Number($('st-rate-backoff').value) * 1000),
      watchHtmlBackoffMs: Math.round(Number($('st-html-backoff').value) * 1000),
      notify: $('st-notify').checked,
      kklxdm: kklxdmVal,
      gnmkdm: $('st-gnmkdm').value.trim(),
      browserPath: $('st-browser').value.trim()
    };
    try {
      const res = await api('PUT', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/settings', payload);
      state.snapshot = res.state;
      closeModal('drawer-settings');
      renderAll();
      toast('设置已保存（下次启动生效）', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('btn-clear-cache').addEventListener('click', async () => {
    if (!confirm('确认清除账号「' + state.currentAccount + '」的登录会话和课程缓存？（待核对记录会保留）')) return;
    try {
      const res = await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/clear-cache');
      state.snapshot = res.state;
      state.pickerCourses = [];
      state.pickerSections.clear();
      state.pickerExpanded.clear();
      renderAll();
      toast('会话与课表缓存已清除', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('btn-delete-account').addEventListener('click', async () => {
    if (!confirm('确认删除本地账号备注「' + state.currentAccount + '」及其会话缓存？')) return;
    try {
      const res = await api('DELETE', '/api/accounts/' + encodeURIComponent(state.currentAccount));
      state.snapshot = res.state;
      state.currentAccount = (res.state.accounts[0] && res.state.accounts[0].name) || '';
      closeModal('drawer-settings');
      renderAll();
      toast('已删除账号', 'info');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('btn-pending-confirm').addEventListener('click', async () => {
    const confirmText = $('pending-clear-input').value.trim();
    try {
      const res = await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/clear-pending', { confirm: confirmText });
      state.snapshot = res.state;
      closeModal('modal-pending');
      renderAll();
      toast('已清除待核对记录', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  // 委托点击（告警栏、目标卡片、账号标签）
  document.addEventListener('click', async e => {
    const closeTarget = e.target.closest('[data-close]');
    if (closeTarget) return closeModal(closeTarget.dataset.close);

    if (e.target.classList.contains('modal-backdrop') || e.target.classList.contains('drawer-backdrop')) {
      e.target.classList.add('hidden');
      return;
    }

    const tab = e.target.closest('[data-tab-acc]');
    if (tab) {
      state.currentAccount = tab.dataset.tabAcc;
      renderAll();
      return;
    }

    const actEl = e.target.closest('[data-action]');
    if (!actEl) return;
    const action = actEl.dataset.action;

    if (action === 'login-now') return triggerLogin();
    if (action === 'open-picker') return openCoursePicker(false);
    if (action === 'open-pending') return openPendingModal();
    if (action === 'edit-target') return openTargetModal(Number(actEl.dataset.idx));
    if (action === 'del-target') {
      const idx = Number(actEl.dataset.idx);
      try {
        const res = await api('DELETE', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/targets/' + idx);
        state.snapshot = res.state;
        renderAll();
        toast('已删除目标', 'info');
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }
    if (action === 'unlock-stale') {
      try {
        const res = await api('POST', '/api/accounts/' + encodeURIComponent(state.currentAccount) + '/unlock-stale');
        state.snapshot = res.state;
        renderAll();
        toast('已清理残留运行锁', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });

  // 日志控制
  document.querySelectorAll('.seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.logFilter = btn.dataset.filter;
      renderLogs();
    });
  });

  $('btn-clear-logs').addEventListener('click', () => {
    if (state.snapshot) state.snapshot.logs = [];
    renderLogs();
  });

  $('btn-copy-logs').addEventListener('click', async () => {
    const lines = ((state.snapshot && state.snapshot.logs) || [])
      .map(l => '[' + l.time + '] ' + (l.account ? '[' + l.account + '] ' : '') + '[' + l.level + '] ' + l.text)
      .join('\n');
    try {
      await navigator.clipboard.writeText(lines || '（暂无日志）');
      toast('已复制脱敏日志到剪贴板', 'ok');
    } catch {
      toast('复制失败，请手动选中复制', 'warn');
    }
  });

  // 倒计时每秒刷新
  setInterval(() => {
    if (!state.snapshot) return;
    const acc = getAccount(state.currentAccount);
    if (!acc) return;
    const task = getTask(acc.name);
    if (task && (task.status === 'waiting_start' || task.status === 'backing_off' || (task.status === 'running' && task.stopAtMs))) {
      renderMetrics(acc, task);
    }
  }, 1000);

  // 关闭防误触
  window.addEventListener('beforeunload', e => {
    if (anyAccountActive()) {
      e.preventDefault();
      e.returnValue = '正在执行选课或监测任务，确定离开界面吗？';
    }
  });

  // 初始化
  refreshState()
    .then(connectSse)
    .catch(err => toast('初始化失败：' + err.message, 'err'));
})();
