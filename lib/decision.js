'use strict';

const { matchTarget, teacherMatches } = require('./params');
const { StopError, NoClassError, blocked } = require('./http');

const id = value => String(value ?? '').trim().toUpperCase();
const code = c => [id(c.kch), id(c.kch_id)].filter(Boolean);

function sameCourse(a, b) {
  return code(a).some(value => code(b).includes(value));
}

function sameClass(a, b) {
  if (!id(a.jxb_id) || id(a.jxb_id) !== id(b.jxb_id)) return false;
  return ['kch', 'kch_id', 'xkxnm', 'xkxqm'].every(k => !id(a[k]) || !id(b[k]) || id(a[k]) === id(b[k]));
}

// Never use a course-level teacher list as proof for a specific section.
function matchesDetail(target, course, detail) {
  if (!id(detail.jxb_id) || !code(course).length) return false;
  if (course.jxb_id && !sameClass(course, detail)) return false;
  if (['kch', 'kch_id', 'xkxnm', 'xkxqm'].some(k => id(course[k]) && id(detail[k]) && id(course[k]) !== id(detail[k]))) return false;
  const merged = { ...course, ...detail };
  if (target.jxbmc.length && !merged.jxbmc) return false;
  if (target.njdm.length && !merged.njdm_id) return false;
  return matchTarget(target, merged) && teacherMatches(target, detail);
}

function judgeSubmit(res) {
  const j = res?.json;
  const obj = j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  const msg = String(obj.msg || obj.message || obj.info || (typeof j === 'string' ? j : res?.text || '')).trim();
  const flag = String(obj.flag ?? obj.code ?? '');
  if (blocked(msg)) return 'restricted';
  if (/名额已满|人数已满|容量已满|余量不足|无剩余名额|无可用名额/.test(msg)) return 'full';
  if (obj.success === false || ['0','false','-1'].includes(flag) || /失败|不成功|未成功|未选|未能|错误|异常/.test(msg)) return 'failed';
  if (/^(?:该课程)?(?:已选|已经选过|无需重复选课)[。！!]*$/.test(msg)) return 'already';
  if (obj.success === true || ['1','true'].includes(flag) || /^(?:1|(?:选课|提交|操作)?成功[。！!]*)$/.test(msg)) return 'accepted';
  return 'unknown';
}

async function candidates(client, target, list, cache) {
  const found = new Map();
  let full = false;
  for (const c of list.filter(row => matchTarget(target, row))) {
    if (!cache.has(c)) cache.set(c, client.detail(c, cache));
    let details;
    try { details = await cache.get(c); }
    catch (e) {
      if (!(e instanceof NoClassError)) throw e;
      full = true;
      continue;
    }
    for (const detail of details) {
      if (!matchesDetail(target, c, detail)) continue;
      const row = { ...c, ...detail };
      const key = JSON.stringify([id(row.kch_id || row.kch), id(row.jxb_id), row.xkxnm, row.xkxqm]);
      found.set(key, { course: c, detail, row });
    }
  }
  if (found.size > 1) throw new StopError('命中多个教学班，请使用教学班 ID 缩小目标，不自动代选。');
  return { selected: found.values().next().value, full };
}

module.exports = { judgeSubmit, candidates, sameClass, sameCourse, matchesDetail };
