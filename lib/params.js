'use strict';

function clonePairs(pairs) {
  return (pairs || []).map(function (p) { return [p[0], p[1]]; });
}

function getPair(pairs, key) {
  for (var i = 0; i < (pairs || []).length; i++) {
    if (pairs[i][0] === key) return pairs[i][1];
  }
  return undefined;
}

function hasPair(pairs, key) {
  return getPair(pairs, key) !== undefined;
}

function delPair(pairs, key) {
  for (var i = pairs.length - 1; i >= 0; i--) {
    if (pairs[i][0] === key) pairs.splice(i, 1);
  }
}

function setPair(pairs, key, value) {
  delPair(pairs, key);
  pairs.push([key, value === undefined || value === null ? '' : String(value)]);
}

function decodeFormPart(s) {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '));
  } catch (e) {
    return String(s);
  }
}

function parsePairs(raw) {
  var out = [];
  if (!raw) return out;
  var parts = String(raw).split('&');
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part) continue;
    var eq = part.indexOf('=');
    var k = eq < 0 ? part : part.slice(0, eq);
    var v = eq < 0 ? '' : part.slice(eq + 1);
    out.push([decodeFormPart(k), decodeFormPart(v)]);
  }
  return out;
}

function encodePairs(pairs) {
  var usp = new URLSearchParams();
  for (var i = 0; i < (pairs || []).length; i++) {
    usp.append(pairs[i][0], pairs[i][1] === undefined || pairs[i][1] === null ? '' : String(pairs[i][1]));
  }
  return usp.toString();
}

function parseMaybeJson(text) {
  var t = String(text === undefined || text === null ? '' : text).replace(/^\uFEFF/, '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch (e) { return t; }
}

function formatXf(xf) {
  return String(xf === undefined || xf === null ? '' : xf).replace(/\.0+$/, '');
}

function pickXkkz(obj) {
  if (!obj) return '';
  if (obj.xkkz_id) return String(obj.xkkz_id);
  if (typeof obj.xkgz === 'string' && obj.xkgz.indexOf('~') > -1) {
    var parts = obj.xkgz.split('~');
    if (parts.length >= 5) return String(parts[4]);
  }
  return '';
}

function extractList(res, fallback = []) {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    var keys = ['tmpList', 'list', 'rows', 'data', 'result'];
    for (var i = 0; i < keys.length; i++) {
      var v = res[keys[i]];
      if (Array.isArray(v)) return v;
      if (v && typeof v === 'object') {
        for (var j = 0; j < keys.length; j++) {
          if (Array.isArray(v[keys[j]])) return v[keys[j]];
        }
      }
    }
  }
  return fallback;
}

function toList(v) {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) {
    return v.map(function (x) { return String(x).trim(); }).filter(Boolean);
  }
  return String(v).split(/[\n,，;；]+/).map(function (s) { return s.trim(); }).filter(Boolean);
}

function normalizeTarget(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var t = {
    group: String(obj.group || '').trim(),
    priority: Number.isFinite(Number(obj.priority)) ? Number(obj.priority) : 0,
    kch: toList(obj.kch),
    jxb: toList(obj.jxb),
    kw: toList(obj.kw !== undefined ? obj.kw : obj.keyword),
    jxbmc: toList(obj.jxbmc !== undefined ? obj.jxbmc : obj.jxb_name),
    teacher: toList(obj.teacher !== undefined ? obj.teacher : obj.jsxm),
    njdm: toList(obj.njdm_id !== undefined ? obj.njdm_id : obj.njdm),
    kklxdm: toList(obj.kklxdm)
  };
  if (!t.kch.length && !t.jxb.length && !t.kw.length && !t.jxbmc.length && !t.teacher.length) return null;
  return t;
}

function normalizeTargets(raw) {
  if (!raw) return [];
  if (typeof raw === 'string') {
    var words = toList(raw);
    return words.length ? [{ kch: [], jxb: [], kw: words, jxbmc: [], teacher: [], njdm: [], kklxdm: [], group: "", priority: 0 }] : [];
  }
  if (Array.isArray(raw)) {
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i];
      var t = typeof item === 'string' ? normalizeTarget({ kw: item }) : normalizeTarget(item);
      if (t) out.push(t);
    }
    return out;
  }
  var single = normalizeTarget(raw);
  return single ? [single] : [];
}

function matchTarget(target, course) {
  var kchVals = [course.kch, course.kch_id]
    .filter(function (v) { return v !== undefined && v !== null && String(v) !== ''; })
    .map(String);
  if (target.kch.length && !target.kch.some(function (v) { return kchVals.indexOf(v) > -1; })) return false;

  if (target.jxb.length && course.jxb_id) {
    var id = String(course.jxb_id || '').toUpperCase();
    if (!target.jxb.some(function (v) { return String(v).toUpperCase() === id; })) return false;
  }

  if (target.kw.length) {
    var hay = (String(course.kcmc || '') + ' ' + String(course.jxbmc || '')).toLowerCase();
    if (!target.kw.some(function (v) { return hay.indexOf(String(v).toLowerCase()) > -1; })) return false;
  }

  if (target.jxbmc.length && course.jxbmc) {
    var jxbHay = String(course.jxbmc || '').toLowerCase();
    if (!target.jxbmc.some(function (v) { return jxbHay.indexOf(String(v).toLowerCase()) > -1; })) return false;
  }

  if (target.njdm.length) {
    var nj = course.njdm_id === undefined || course.njdm_id === null ? '' : String(course.njdm_id);
    if (nj && target.njdm.indexOf(nj) < 0) return false;
  }

  if (target.kklxdm && target.kklxdm.length) {
    var lx = course.kklxdm === undefined || course.kklxdm === null ? '' : String(course.kklxdm);
    if (lx && target.kklxdm.indexOf(lx) < 0) return false;
  }

  // 列表可能只给出课程级信息，教师只能由最终教学班确认。
  return true;
}

function teacherMatches(target, detail) {
  if (!target.teacher.length) return true;
  const normalize = v => String(v).trim().toLowerCase();
  const names = [detail.jsxx, detail.jsxm, detail.jsmc, detail.teacher, detail.jsxmzc, detail.jgh, detail.jsgh]
    .filter(Boolean).flatMap(v => String(v).split(/[;；,，、]/))
    .flatMap(v => v.split('/').slice(0, 2)).map(normalize).filter(Boolean);
  return target.teacher.some(v => names.includes(normalize(v)));
}

function teacherText(c) {
  if (!c) return '';
  if (c.jsxx) {
    return String(c.jsxx).split(/[;；]/).map(function (part) {
      var a = part.split('/');
      if (a.length >= 2 && a[1]) return a[1] + (a[0] ? '(' + a[0] + ')' : '');
      return part;
    }).filter(Boolean).join('、');
  }
  return c.jsxm || c.jsmc || c.teacher || '';
}

function targetLabel(t) {
  var parts = [];
  if (t.kch.length) parts.push('kch=' + t.kch.join('/'));
  if (t.jxb.length) parts.push('jxb=' + t.jxb.join('/'));
  if (t.kw.length) parts.push('kw=' + t.kw.join('/'));
  if (t.jxbmc.length) parts.push('jxbmc=' + t.jxbmc.join('/'));
  if (t.teacher.length) parts.push('teacher=' + t.teacher.join('/'));
  if (t.njdm.length) parts.push('njdm=' + t.njdm.join('/'));
  if (t.kklxdm && t.kklxdm.length) parts.push('类别=' + t.kklxdm.join('/'));
  if (t.group) parts.push('互斥组=' + t.group);
  if (t.priority) parts.push('优先级=' + t.priority);
  return parts.join(' & ') || '(空目标)';
}

module.exports = {
  clonePairs: clonePairs,
  getPair: getPair,
  hasPair: hasPair,
  delPair: delPair,
  setPair: setPair,
  parsePairs: parsePairs,
  encodePairs: encodePairs,
  parseMaybeJson: parseMaybeJson,
  formatXf: formatXf,
  pickXkkz: pickXkkz,
  extractList: extractList,
  toList: toList,
  normalizeTargets: normalizeTargets,
  matchTarget: matchTarget,
  teacherMatches: teacherMatches,
  teacherText: teacherText,
  targetLabel: targetLabel
};
