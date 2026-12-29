'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PORTABLE_DIR = path.join(DIST, 'nbt-Course-portable');
const BUILD_TMP = path.join(DIST, 'build-tmp');
const ZIP_PATH = path.join(DIST, 'nbt-Course-win-x64.zip');
const EXE_NAME = '选课助手.exe';

function findCsc() {
  const candidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('未找到 Windows .NET Framework 编译器 csc.exe。');
}

// Generate a clean 32x32 32-bit BGRA Windows ICO (cobalt blue rounded square with white check glyph).
function generateIcon(destFile) {
  const w = 32;
  const h = 32;
  const pixels = Buffer.alloc(w * h * 4);

  function setPx(x, y, r, g, b, a) {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    // ICO BMP rows are bottom-to-top
    const row = (h - 1 - y);
    const idx = (row * w + x) * 4;
    pixels[idx] = b;
    pixels[idx + 1] = g;
    pixels[idx + 2] = r;
    pixels[idx + 3] = a;
  }

  function inRoundedSquare(x, y, pad, radius) {
    const x0 = pad;
    const y0 = pad;
    const x1 = w - 1 - pad;
    const y1 = h - 1 - pad;
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = x < x0 + radius ? x0 + radius : (x > x1 - radius ? x1 - radius : x);
    const cy = y < y0 + radius ? y0 + radius : (y > y1 - radius ? y1 - radius : y);
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= radius * radius;
  }

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    const nx = x1 + t * dx;
    const ny = y1 + t * dy;
    return Math.hypot(px - nx, py - ny);
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!inRoundedSquare(x, y, 2, 7)) {
        setPx(x, y, 0, 0, 0, 0);
        continue;
      }
      // Subtle top-left to bottom-right cobalt blue gradient
      const t = (x + y) / (w + h);
      const r = Math.round(37 + t * 22);
      const g = Math.round(99 + t * 31);
      const b = Math.round(235 + t * 11);
      setPx(x, y, r, g, b, 255);

      // Crisp white checkmark emblem
      const d1 = distToSegment(x, y, 9.5, 16.5, 14.0, 21.0);
      const d2 = distToSegment(x, y, 14.0, 21.0, 22.8, 11.2);
      const d = Math.min(d1, d2);
      if (d <= 2.1) {
        setPx(x, y, 255, 255, 255, 255);
      } else if (d <= 2.8) {
        const alpha = 1 - (d - 2.1) / 0.7;
        setPx(
          x, y,
          Math.round(r + (255 - r) * alpha),
          Math.round(g + (255 - g) * alpha),
          Math.round(b + (255 - b) * alpha),
          255
        );
      }
    }
  }

  const andMask = Buffer.alloc((w / 8) * h, 0);
  const bmpHeader = Buffer.alloc(40);
  bmpHeader.writeUInt32LE(40, 0);        // biSize
  bmpHeader.writeInt32LE(w, 4);          // biWidth
  bmpHeader.writeInt32LE(h * 2, 8);      // biHeight (XOR + AND)
  bmpHeader.writeUInt16LE(1, 12);        // biPlanes
  bmpHeader.writeUInt16LE(32, 14);       // biBitCount
  bmpHeader.writeUInt32LE(0, 16);        // BI_RGB
  bmpHeader.writeUInt32LE(pixels.length + andMask.length, 20);

  const imageData = Buffer.concat([bmpHeader, pixels, andMask]);

  const icoHeader = Buffer.alloc(6 + 16);
  icoHeader.writeUInt16LE(0, 0);         // reserved
  icoHeader.writeUInt16LE(1, 2);         // type = icon
  icoHeader.writeUInt16LE(1, 4);         // count = 1
  icoHeader.writeUInt8(w, 6);            // width
  icoHeader.writeUInt8(h, 7);            // height
  icoHeader.writeUInt8(0, 8);            // palette
  icoHeader.writeUInt8(0, 9);            // reserved
  icoHeader.writeUInt16LE(1, 10);        // planes
  icoHeader.writeUInt16LE(32, 12);       // bpp
  icoHeader.writeUInt32LE(imageData.length, 14);
  icoHeader.writeUInt32LE(22, 18);       // offset

  fs.writeFileSync(destFile, Buffer.concat([icoHeader, imageData]));
}

function copyDirFiltered(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirFiltered(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function assertNoPrivateFiles(dir) {
  const forbiddenNames = new Set(['config.json', 'state.json', 'templates.json', 'last_list.json', 'live.lock']);
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (lower === 'accounts' || lower === '.tmp' || lower === '.git') {
          throw new Error('隐私安全拦截：发布目录中不应出现 ' + full);
        }
        stack.push(full);
      } else {
        if (forbiddenNames.has(lower) || lower.endsWith('.dpapi') || lower.endsWith('.log')) {
          throw new Error('隐私安全拦截：发布目录中发现敏感文件 ' + full);
        }
      }
    }
  }
}

function zipPortableDir(srcDir, zipFile) {
  fs.rmSync(zipFile, { force: true });
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${srcDir.replace(/'/g, "''")}', '${zipFile.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false, [System.Text.Encoding]::UTF8)`
  ].join(';');
  const r = spawnSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true
  });
  if (r.status !== 0) {
    throw new Error('压缩 ZIP 失败：' + (r.stderr || r.stdout || r.status));
  }
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('build-exe.js 仅支持在 Windows 上构建 .exe 发布包。');
  }
  const csc = findCsc();
  console.log('[build] 使用编译器:', csc);

  const stageDir = path.join(DIST, '_stage');
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(BUILD_TMP, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(BUILD_TMP, { recursive: true });

  const icoPath = path.join(BUILD_TMP, 'app.ico');
  generateIcon(icoPath);

  const rawExe = path.join(BUILD_TMP, 'launcher.exe');
  const csPath = path.join(ROOT, 'launcher', 'Launcher.cs');
  const compile = spawnSync(csc, [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/utf8output',
    '/win32icon:' + icoPath,
    '/r:System.dll',
    '/r:System.Windows.Forms.dll',
    '/out:' + rawExe,
    csPath
  ], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TEMP: BUILD_TMP, TMP: BUILD_TMP }
  });

  if (compile.status !== 0 || !fs.existsSync(rawExe)) {
    throw new Error('编译 Launcher.cs 失败:\n' + (compile.stdout || '') + (compile.stderr || ''));
  }

  const stageExe = path.join(stageDir, EXE_NAME);
  fs.copyFileSync(rawExe, stageExe);

  // Copy top-level user docs & example config into clean stage
  for (const file of ['config.example.json', 'README.md', 'LICENSE']) {
    const src = path.join(ROOT, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stageDir, file));
  }

  // Assemble resources/app in stage
  const appDest = path.join(stageDir, 'resources', 'app');
  fs.mkdirSync(appDest, { recursive: true });
  for (const file of ['grab.js', 'package.json', 'config.example.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(appDest, file));
  }
  copyDirFiltered(path.join(ROOT, 'lib'), path.join(appDest, 'lib'));
  copyDirFiltered(path.join(ROOT, 'ui'), path.join(appDest, 'ui'));

  const pwSrc = path.join(ROOT, 'node_modules', 'playwright-core');
  if (!fs.existsSync(pwSrc)) {
    throw new Error('找不到 node_modules/playwright-core，请先运行 npm install。');
  }
  copyDirFiltered(pwSrc, path.join(appDest, 'node_modules', 'playwright-core'));

  // Copy bundled node.exe runtime
  const localNode = path.join(ROOT, 'runtime', 'node.exe');
  const nodeSrc = fs.existsSync(localNode) ? localNode : process.execPath;
  const runtimeDest = path.join(stageDir, 'resources', 'runtime');
  fs.mkdirSync(runtimeDest, { recursive: true });
  fs.copyFileSync(nodeSrc, path.join(runtimeDest, 'node.exe'));

  // Privacy guard check on the clean stage before zipping
  assertNoPrivateFiles(stageDir);

  const skipZip = process.argv.includes('--no-zip');
  if (!skipZip) {
    console.log('[build] 正在打包发布压缩包…');
    zipPortableDir(stageDir, ZIP_PATH);
    const mb = (fs.statSync(ZIP_PATH).size / (1024 * 1024)).toFixed(2);
    console.log('[build] 发布压缩包已生成:', ZIP_PATH, '(' + mb + ' MB)');
  }

  // Sync clean stage into dist/nbt-Course-portable without wiping local test config.json/accounts
  const cleanAll = process.argv.includes('--clean');
  if (cleanAll) fs.rmSync(PORTABLE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PORTABLE_DIR, { recursive: true });
  for (const file of [EXE_NAME, 'config.example.json', 'README.md', 'LICENSE']) {
    const src = path.join(stageDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(PORTABLE_DIR, file));
  }
  fs.rmSync(path.join(PORTABLE_DIR, 'resources'), { recursive: true, force: true });
  copyDirFiltered(path.join(stageDir, 'resources'), path.join(PORTABLE_DIR, 'resources'));

  // Ensure executables run at standard Medium integrity even if built inside a low-integrity workspace.
  const icaclsExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const finalExe = path.join(PORTABLE_DIR, EXE_NAME);
  if (fs.existsSync(icaclsExe)) {
    for (const bin of [finalExe, path.join(PORTABLE_DIR, 'resources', 'runtime', 'node.exe')]) {
      spawnSync(icaclsExe, [bin, '/setintegritylevel', 'Medium'], { windowsHide: true });
    }
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(BUILD_TMP, { recursive: true, force: true });
  console.log('[build] 构建完成！双击即可运行:', finalExe);
}

main();
