'use strict';

const { normalizeTargets, matchTarget, targetLabel, teacherText } = require('./params');
const { SessionExpiredError, RejectedError, UpstreamHtmlError, StopError, TransientReadError, RateLimitError } = require('./http');
const { candidates, sameClass, sameCourse, judgeSubmit, matchesDetail } = require('./decision');

const { observe, seats, describeSeats, checkRestriction } = require('./seats');

class UserStoppedError extends Error {
  constructor(message) {
    super(message || '已手动停止');
    this.name = 'UserStoppedError';
    this.code = 'USER_STOPPED';
  }
}

class ScheduledEndError extends Error {
  constructor(message) {
    super(message || '已到定时结束时间，自动停止');
    this.name = 'ScheduledEndError';
    this.code = 'SCHEDULED_END';
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new UserStoppedError());
  const timer = setTimeout(() => {
    if (signal) signal.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  function onAbort() {
    clearTimeout(timer);
    reject(new UserStoppedError());
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
});

function waitWithSignal(wait, ms, signal) {
  if (!signal) return wait(ms);
  if (wait === sleep) return sleep(ms, signal);
  if (signal.aborted) return Promise.reject(new UserStoppedError());
  return new Promise((resolve, reject) => {
    let settled = false;
    function onAbort() {
      if (settled) return;
      settled = true;
      reject(new UserStoppedError());
    }
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(wait(ms)).then(
      val => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) { settled = true; resolve(val); }
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) { settled = true; reject(err); }
      }
    );
  });
}

const duration = (ms, fallback) => Math.min(3600000, Math.max(1000, Number(ms) || fallback));

// All HTTP clients created for a batch reserve slots on the same clock.
function createGate(gap, limit, wait = sleep, windowMs = 0, onSlot = null) {
  const timestamps = [];
  let tail = Promise.resolve();
  let next = 0;
  let used = 0;
  return (deadline, immediateWrite = false, signal = null) => {
    const slot = tail.then(async () => {
      if (signal?.aborted) throw new UserStoppedError();
      if (!windowMs && used >= limit) throw new StopError('本批账号已达到总请求上限。');
      // A watch write may use the next polling slot early. Charge its full
      // interval to subsequent reads, with no exception to the rolling cap.
      const quotaTime = windowMs && timestamps.length >= limit ? timestamps[0] + windowMs : 0;
      const advance = windowMs && immediateWrite && next <= Date.now() + gap;
      const start = Math.max(quotaTime, advance ? 0 : next);
      if (Math.max(start, Date.now()) >= deadline) throw new StopError('已到运行时限。');
      if (start > Date.now()) await waitWithSignal(wait, start - Date.now(), signal);
      if (signal?.aborted) throw new UserStoppedError();
      if (Date.now() >= deadline) throw new StopError('已到运行时限。');
      const now = Date.now();
      next = Math.max(next, now) + gap;
      if (windowMs) {
        if (timestamps.length >= limit) timestamps.shift();
        timestamps.push(now);
      } else used++;
      if (typeof onSlot === 'function') {
        const activeCount = windowMs ? timestamps.filter(ts => now - ts < windowMs).length : used;
        onSlot({ used: activeCount, limit, windowMs, gap });
      }
    });
    tail = slot.catch(() => {});
    return slot;
  };
}

async function verify(client, row, wait, onRoster) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await wait(2500);
    const selected = await client.choosed();
    onRoster?.(selected);
    if (selected.some(item => sameClass(item, row))) return true;
  }
  return false;
}

async function commit(client, candidate, request, journal, wait, onRoster) {
  const row = candidate.row;
  // Commit intent before the write. A timeout, crash, or ambiguous response leaves it in place.
  journal.set({ kch: row.kch, kch_id: row.kch_id, jxb_id: row.jxb_id,
    xkxnm: row.xkxnm, xkxqm: row.xkxqm, at: new Date().toISOString() });
  let result = 'unknown';
  try {
    result = judgeSubmit(await client.submit(request));
  } catch (e) {
    if (e instanceof RejectedError || e instanceof SessionExpiredError || e instanceof StopError) {
      throw new StopError('提交被中止，已保留待核对记录。请到官方课表核实。');
    }
    // A transport failure does not prove the write failed. Only read back below.
  }
  let confirmed;
  try { confirmed = await verify(client, row, wait, onRoster); }
  catch {
    throw new StopError('提交后无法核对课表，已停止并保留待核对记录。');
  }
  if (confirmed || ['restricted', 'failed', 'full'].includes(result)) journal.clear();
  if (confirmed) return 'confirmed';
  if (result === 'full') return 'full';
  if (result === 'restricted') throw new StopError('学校返回选课限制，已停止，请在教务系统核对资格、学分和时间。');
  if (result === 'failed') throw new StopError('学校返回选课失败，课表未确认，停止重试。');
  throw new StopError('课表未确认本次提交，已保留待核对记录，不会重复提交。');
}

function owned(target, list) {
  return list.some(row => {
    if (!row.jxb_id) return false;
    return matchesDetail(target, row, row);
  });
}

async function run({ cfg, client, query, journal, log, once, renew, wait = sleep, signal = null, onEvent = null }) {
  const emit = evt => { if (typeof onEvent === 'function') { try { onEvent(evt); } catch { /* ignore */ } } };
  const live = cfg.liveAuthorized && cfg.dryRun === false;
  const tasks = normalizeTargets(cfg.targets).map((target, i) => ({ target, number: i + 1, next: 0 }))
    .sort((a, b) => b.target.priority - a.target.priority);
  if (!tasks.length) throw new StopError('请先设置目标课程。');
  if (tasks.some(({target:t}) => t.group && !t.jxb.length && !t.kch.length)) {
    throw new StopError('互斥组必须指定课程号或教学班 ID，才能核对已有课程。');
  }
  const watch = cfg.watch === true && !once;
  const interval = watch ? duration(cfg.watchIntervalMs, 1000) : duration(cfg.intervalMs, 1500);
  const stopAtMs = Number.isFinite(Number(cfg.stopAtMs)) && Number(cfg.stopAtMs) > 0 ? Number(cfg.stopAtMs) : 0;
  const deadline = watch ? (stopAtMs || Infinity) : Math.min(Date.now() + duration(cfg.maxRunMs, 900000), stopAtMs || Infinity);
  const history = new Map();
  const notify = () => {
    if (cfg.notify !== false && process.stdout.isTTY) process.stdout.write('\x07');
  };
  if (watch) log('持续监测，' + (stopAtMs ? ('将于 ' + (cfg.stopAt || '设定时间') + ' 自动结束，') : '不限总时长（直到选上或手动停止），') +
    '目标间隔 ' + interval / 1000 + ' 秒，多个目标共享请求间隔，Ctrl+C 停止。' +
    (live ? (cfg.includeOpen ? '首轮有余量也会提交。' : '首轮只记录基线，此后有新增余量才提交。') : '只读观察，不提交。'));
  client.deadline = deadline;
  if (signal) client.signal = signal;
  // Never reuse section details across rounds. Only cache the slower discovery reads.
  let catalog = null;
  let roster = null;
  let refreshCatalog = 0;
  let refreshRoster = 0;
  let cycle = 0;
  let failures = 0;
  let rateFailures = 0;
  let renewed = false;
  const groups = new Set();
  const complete = task => {
    task.done = true;
    if (task.target.group) groups.add(task.target.group);
  };
  const finished = task => task.done || groups.has(task.target.group);
  const pause = ms => waitWithSignal(wait, Math.max(0, Math.min(ms, deadline - Date.now())), signal);
  const commitPause = ms => wait(Math.max(0, Math.min(ms, deadline - Date.now())));
  emit({ type: 'start', live, watch, intervalMs: interval, targetCount: tasks.length });
  log(live ? '实跑，只有官方已选课表确认才会报告成功。' : '模拟预检，不会提交选课。');
  for (const t of tasks) log('目标 #' + t.number + ' ' + targetLabel(t.target));
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new UserStoppedError();
    const roundStart = Date.now();
    cycle++;
    try {
      const pending = journal.get();
      if (pending && live) {
        const selected = await client.choosed();
        if (!selected.some(row => sameClass(row, pending))) throw new StopError('上次提交尚未确认，请先核对官方课表并处理待核对记录。');
        journal.clear();
        log('已核实上次提交的教学班。', 'OK');
      } else if (pending) log('存在待核对记录，实跑前需核实。', 'WARN');
      const active = tasks.filter(task => !finished(task) && Date.now() >= task.next);
      if (!active.length) {
        if (tasks.every(finished)) return true;
        await pause(Math.min(...tasks.filter(t => !finished(t)).map(t => t.next)) - Date.now());
        continue;
      }
      const canRead = !!client.tpl.choosed;
      if (!canRead && live) throw new StopError('未捕获已选课表，禁止提交。请重新登录并打开已选课程。');
      if (!canRead) log('缺少已选课表，预检仅检查匹配条件，无法实跑。', 'WARN');
      if (!watch || !roster || Date.now() >= refreshRoster) {
        roster = canRead ? await client.choosed() : [];
        refreshRoster = Date.now() + 60000;
      }
      let chosen = roster;
      if (live || watch) {
        for (const task of tasks) {
          if (!finished(task) && owned(task.target, chosen)) {
            complete(task);
            emit({ type: 'target', number: task.number, status: 'confirmed', note: '已在官方课表中' });
            log('目标 #' + task.number + ' 已在课表中。', 'OK');
          }
        }
        if (tasks.every(finished)) return true;
      }
      if (!watch || !catalog || Date.now() >= refreshCatalog) {
        catalog = await query(client);
        refreshCatalog = Date.now() + 60000;
      }
      const list = catalog;
      const cache = new Map();
      const attempted = new Set();
      emit({ type: 'round', cycle, catalogCount: list.length, at: Date.now() });
      if (!watch || cycle === 1 || cycle % 60 === 0) log('第 ' + cycle + ' 轮，当前课程列表有 ' + list.length + ' 条课程记录。');
      let passed = 0;
      for (const task of active) {
        if (signal?.aborted) throw new UserStoppedError();
        if (finished(task)) continue;
        const label = '目标 #' + task.number + ' ';
        const { selected, full } = await candidates(client, task.target, list, cache);
        if (!selected) {
          if (!watch && full) task.next = Date.now() + duration(cfg.noClassCooldownMs, 60000);
          emit({ type: 'target', number: task.number, status: full ? 'full' : 'missing', note: full ? '当前无可用教学班' : '课表中暂未出现' });
          if (once && !live) log(label + '未找到：当前课程列表 ' + list.length + ' 条记录中没有匹配的课程或教学班。', 'WARN');
          else if (once || cycle === 1 || (watch && !task.missing)) log(label + '未找到匹配教学班。' + (watch ? '继续等待。' : ''), 'WARN');
          // Discover new listings on the next round if there are no matching rows.
          if (watch && !list.some(c => matchTarget(task.target, c))) refreshCatalog = 0;
          task.missing = true;
          continue;
        }
        const { course, detail, row } = selected;
        const teacherName = teacherText(detail) || '教师未提供';
        const description = label + (row.kcmc || row.kch || '') + ' | ' + row.jxb_id + ' | ' +
          teacherName + ' | ' + (row.sksj || '时间未提供');
        const seatSnap = seats(detail);
        const baseTargetEvt = {
          type: 'target',
          number: task.number,
          courseName: row.kcmc || row.kch || '',
          kch: row.kch || row.kch_id || '',
          jxbId: row.jxb_id || '',
          jxbmc: row.jxbmc || '',
          teacher: teacherName,
          time: row.sksj || '',
          seats: seatSnap
        };
        if (chosen.some(item => sameClass(item, row))) {
          if (live || watch) complete(task);
          passed++;
          emit({ ...baseTargetEvt, status: 'confirmed', note: '已在官方课表中' });
          log(description + ' 已核对，在已选课表中。', 'OK');
          continue;
        }
        if (chosen.some(item => sameCourse(item, row))) throw new StopError(label + '课表已有同课程的其他班或班号不明，停止自动操作。');
        let offer;
        if (watch) {
          if (live) checkRestriction(course, detail);
          offer = observe(history, selected, cfg.includeOpen || task.missing);
          const seatStatus = offer.available > 0 ? 'available' : (offer.available === 0 ? 'full' : 'searching');
          emit({ ...baseTargetEvt, status: seatStatus, seats: { capacity: offer.capacity, taken: offer.taken, available: offer.available }, event: offer.event || '', note: describeSeats(offer) });
          if (task.missing || task.lastKey !== offer.key || offer.changed) {
            log(description + ' | ' + describeSeats(offer) + (offer.event ? ' | ' + offer.event : '') +
              (offer.available === null ? '，数据不完整，继续等待。' : ''));
            if (offer.event && !live) notify();
          }
          task.missing = false;
          task.lastKey = offer.key;
          if (!live || !offer.offer) continue;
        }
        if (attempted.has(row.jxb_id)) {
          task.next = Date.now() + duration(cfg.noClassCooldownMs, 60000);
          continue;
        }
        const request = client.prepareSubmission(course, detail);
        if (!live) {
          emit({ ...baseTargetEvt, status: seatSnap.available > 0 ? 'available' : 'matched', note: describeSeats(seatSnap) + '（预检就绪）' });
          if (once) log('找到：' + description + ' | ' + describeSeats(seatSnap) + '。参数已构造，未提交。', 'OK');
          else log(description + ' | ' + describeSeats(seatSnap) + ' 匹配且参数已构造，未验证学校是否接受。', 'INFO');
          if (canRead) passed++;
          continue;
        }
        // Watch mode uses the current roster snapshot. Verification after a
        // write replaces it for all subsequent targets, including other groups.
        const latest = watch ? chosen : await client.choosed();
        if (latest.some(item => sameClass(item, row))) {
          complete(task);
          emit({ ...baseTargetEvt, status: 'confirmed', note: '提交前已确认选中' });
          log(description + ' 提交前已确认选中。', 'OK');
          continue;
        }
        if (latest.some(item => sameCourse(item, row))) throw new StopError(label + '同课程已有记录，请人工核对。');
        if (task.target.group && tasks.some(t => t.target.group === task.target.group && owned(t.target, latest))) {
          groups.add(task.target.group);
          emit({ ...baseTargetEvt, status: 'skipped', note: '互斥组已有已选课程' });
          log(label + '互斥组已有已选课程，跳过。');
          continue;
        }
        if (task.target.group && tasks.some(t => t.target.group === task.target.group &&
            latest.some(item => t.target.kch.some(k => [item.kch, item.kch_id].map(String).includes(k)) ||
              t.target.jxb.some(k => k.toUpperCase() === String(item.jxb_id).toUpperCase())))) {
          throw new StopError('同组已有相关课程，但教学班信息不完整或不匹配，请手动核对。');
        }
        if (signal?.aborted) throw new UserStoppedError();
        if (watch) offer.consume();
        emit({ ...baseTargetEvt, status: 'submitting', note: '发现余量，正在提交并核对课表' });
        log(description + ' 准备提交。');
        attempted.add(row.jxb_id);
        const result = await commit(client, selected, request, journal, commitPause, verified => {
          chosen = roster = verified;
          refreshRoster = Date.now() + 60000;
        });
        cache.clear();
        if (result === 'confirmed') {
          complete(task);
          emit({ ...baseTargetEvt, status: 'confirmed', note: '官方课表已确认选上' });
          log(description + ' 官方课表已确认。', 'OK');
          if (watch) notify();
        } else {
          task.next = Date.now() + Math.max(duration(cfg.cooldownMs, 3000), duration(cfg.noClassCooldownMs, 60000));
          emit({ ...baseTargetEvt, status: 'full', note: '服务器提示已满，继续监测' });
          log(label + '名额已满，进入等待。', 'WARN');
        }
      }
      failures = 0;
      rateFailures = 0;
      // A full successful round confirms the renewed session actually works.
      if (watch) renewed = false;
      if ((live || watch) && tasks.every(finished)) return true;
      if (once) return !live && passed === tasks.length;
      // Start-to-start timing. Do not queue missed ticks or overlap reads.
      const delay = watch ? interval - (Date.now() - roundStart) : interval;
      if (delay > 0) await pause(delay);
    } catch (e) {
      if (e instanceof UserStoppedError) throw e;
      if (stopAtMs && Date.now() >= stopAtMs && !journal.get()) throw new ScheduledEndError();
      catalog = roster = null;
      if (watch && e instanceof SessionExpiredError) notify();
      if (e instanceof SessionExpiredError && renew && !renewed && !journal.get()) {
        renewed = true;
        emit({ type: 'renew', message: '会话已过期，等待重新登录' });
        client = await renew();
        client.deadline = deadline;
        if (signal) client.signal = signal;
        if (watch) {
          // A new login may refer to a new term. Do not reuse pending seat offers.
          history.clear();
          for (const task of tasks) task.missing = false;
        }
        continue;
      }
      // Only read polling may wait out rate limits and maintenance pages.
      // Writes are never retried here: a pending journal or submit error stops.
      if (watch && !journal.get() &&
          (e instanceof TransientReadError || e instanceof RateLimitError || e instanceof UpstreamHtmlError)) {
        let delay;
        let reason = 'network';
        if (e instanceof RateLimitError) {
          reason = 'rate_limit';
          const base = Math.max(interval, Math.min(3600000, Number(cfg.watchRateLimitBackoffMs) || 300000));
          delay = Math.min(900000, base * 2 ** Math.min(3, rateFailures++));
          if (e.retryAfterMs > 0) delay = Math.max(delay, Math.min(86400000, e.retryAfterMs));
          log('学校限流或服务繁忙，' + delay / 1000 + ' 秒后自动恢复只读检查（不提交）。', 'WARN');
        } else if (e instanceof UpstreamHtmlError) {
          reason = 'html';
          const base = Math.max(interval, Math.min(3600000, Number(cfg.watchHtmlBackoffMs) || 60000));
          delay = Math.min(300000, base * 2 ** Math.min(3, failures++));
          log('教务返回异常网页（可能维护或风控），' + delay / 1000 + ' 秒后自动恢复只读检查。', 'WARN');
        } else {
          delay = Math.max(interval, Math.min(300000, 60000 * 2 ** Math.min(3, failures++)));
          log('网络或服务暂时不可用，' + delay / 1000 + ' 秒后恢复只读检查。', 'WARN');
        }
        emit({ type: 'backoff', reason, delayMs: delay, resumeAt: Date.now() + delay });
        await pause(delay);
        emit({ type: 'backoff', reason: '', delayMs: 0, resumeAt: 0 });
        continue;
      }
      if (e instanceof SessionExpiredError || e instanceof StopError || e instanceof RejectedError ||
          e instanceof UpstreamHtmlError || journal.get() || once || ++failures >= 3) throw e;
      const errDelay = duration(cfg.errorCooldownMs, 5000) * (2 ** (failures - 1));
      emit({ type: 'backoff', reason: 'error', delayMs: errDelay, resumeAt: Date.now() + errDelay });
      log('读取失败，退避后重试，第 ' + failures + '/3 次。', 'WARN');
      await pause(errDelay);
      emit({ type: 'backoff', reason: '', delayMs: 0, resumeAt: 0 });
    }
  }
  if (stopAtMs && Date.now() >= stopAtMs) throw new ScheduledEndError();
  throw new StopError('达到运行时限，仍有未确认目标。');
}

module.exports = { run, createGate, sleep, commit, UserStoppedError, ScheduledEndError };
