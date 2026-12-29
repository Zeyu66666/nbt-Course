'use strict';

const { blocked, StopError, RateLimitError, isRateLimitMessage } = require('./http');

function count(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (!/^\d+$/.test(String(value).trim())) return null;
  return Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

// Use numbers from a single section snapshot. List-level totals may be stale.
function seats(detail) {
  const capacity = count(detail.jxbrl);
  const taken = count(detail.yxzrs);
  const explicit = count(detail.syrs);
  let available = null;
  if (capacity !== null && taken !== null) available = Math.max(0, capacity - taken);
  if (detail.syrs != null && String(detail.syrs).trim() !== '') {
    available = explicit === null ? null : Math.min(explicit, available ?? explicit);
  }
  if (capacity === 0) available = 0;
  return { capacity, taken, available };
}

function describeSeats(info) {
  return '容量 ' + (info.capacity ?? '?') + '，已选 ' + (info.taken ?? '?') +
    '，估算余量 ' + (info.available ?? '未知');
}

function checkRestriction(...sources) {
  for (const source of sources) {
    if (!source) continue;
    const reason = [source.msg, source.message, source.info, source.xkztmc, source.xkzt, source.bkxyy, source.tips].join(' ');
    if (isRateLimitMessage(reason)) {
      throw new RateLimitError('学校提示操作频繁或限流，稍后自动退避重试。');
    }
    if (blocked(reason) || /^(0|false|否)$/i.test(String(source.sfkx))) {
      throw new StopError('学校提示禁选或受限，已停止。请核对官方开放时间和选课资格。');
    }
  }
}

// Keep separate snapshots for each actual section, even for repeated targets.
// An offer is consumed only immediately before a write, never by a failed read.
function observe(history, selected, includeOpen) {
  const { row, detail } = selected;
  const key = JSON.stringify([row.xkxnm, row.xkxqm, row.kch_id || row.kch, String(row.jxb_id).toUpperCase()]);
  const now = seats(detail);
  const prev = history.get(key);
  const hasSeats = now.available !== null && now.available > 0;
  const increased = prev && prev.available !== null && now.available > prev.available;
  const changed = !prev || ['capacity','taken','available'].some(k => prev[k] !== now[k]);
  let event = '';
  if (hasSeats && increased) {
    if (prev.capacity !== null && now.capacity > prev.capacity) event = '扩容后有余量';
    else if (now.taken !== null && prev.taken !== null && now.taken < prev.taken) event = '已选人数减少，出现回流';
    else event = '余量增加';
  } else if (hasSeats && !prev && includeOpen) event = '发现可用名额';
  const threshold = prev?.offer ? prev.threshold : (increased ? prev.available : 0);
  const offer = hasSeats && now.available > threshold && (!!event || !!prev?.offer);
  const sample = { ...now, offer, threshold };
  history.set(key, sample);
  return { ...sample, event, changed, key, consume() { sample.offer = false; } };
}

module.exports = { seats, describeSeats, checkRestriction, observe };
