'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Send data via pipes, never command-line arguments or plaintext temp files.
function protect(data, decrypt = false) {
  if (process.platform !== 'win32') throw new Error('本机会话保护需要 Windows。');
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$result=[Security.Cryptography.ProtectedData]::' + (decrypt ? 'Unprotect' : 'Protect') +
      '($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))'
  ].join(';');
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: data.toString('base64'), windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024
  });
  if (result.status !== 0 || !result.stdout) throw new Error('Windows 会话保护失败，请检查本机用户环境或重新登录。');
  return Buffer.from(result.stdout, 'base64');
}

function savePrivate(file, value) {
  const bytes = protect(Buffer.from(JSON.stringify(value)));
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readPrivate(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(protect(fs.readFileSync(file), true).toString('utf8'));
}

function files(dir) {
  return {
    dir, session: path.join(dir, 'session.dpapi'), list: path.join(dir, 'last_list.dpapi'),
    pending: path.join(dir, 'pending.dpapi'), lock: path.join(dir, 'live.lock')
  };
}

const held = new Set();

function releaseAll() {
  for (const file of held) {
    try { fs.rmSync(file, { force: true }); } catch { /* leave a stale lock on failure */ }
  }
  held.clear();
}

function acquire(file) {
  // Fail closed on an abandoned lock. Never silently replace another process's lock.
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw new Error('此账号有运行锁，请检查是否还有任务运行。异常退出后请按说明核对并解除。');
  }
  held.add(file);
  return () => {
    if (held.delete(file)) fs.rmSync(file, { force: true });
  };
}

module.exports = { files, readPrivate, savePrivate, acquire, releaseAll };
