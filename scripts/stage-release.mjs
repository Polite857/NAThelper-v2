/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const shellPublish = path.join(root, 'shell', 'publish');
const releaseRoot = path.join(root, 'release');
const out = path.join(releaseRoot, 'NAThelper');

const required = [
  path.join(dist, 'main', 'main.js'),
  path.join(dist, 'renderer', 'index.html'),
  path.join(shellPublish, 'NAThelper.exe'),
  path.join(shellPublish, 'NAThelper.dll'),
  path.join(shellPublish, 'NAThelper.runtimeconfig.json'),
];
for (const file of required) if (!fs.existsSync(file)) throw new Error(`缺少打包文件：${file}`);

fs.rmSync(releaseRoot, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'app'), { recursive: true });
fs.cpSync(dist, path.join(out, 'app', 'dist'), { recursive: true });

let shellBytes = 0; let shellFiles = 0;
for (const entry of fs.readdirSync(shellPublish, { withFileTypes: true })) {
  if (entry.name.toLowerCase().endsWith('.xml') || entry.name.toLowerCase().endsWith('.pdb')) continue;
  const source = path.join(shellPublish, entry.name);
  const target = path.join(out, entry.name);
  fs.cpSync(source, target, { recursive: true });
  if (entry.isFile()) { shellBytes += fs.statSync(source).size; shellFiles++; }
  else {
    const walk = (dir) => { for (const item of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, item.name); if (item.isFile()) { shellBytes += fs.statSync(p).size; shellFiles++; } else walk(p); } };
    walk(source);
  }
}

// 文档已统一到 ../MDs/NAThelper；发布时从那里复制两份给用户。
const docsRoot = path.resolve(root, '..', 'MDs', 'NAThelper');
for (const doc of ['README_V2.md', 'DELIVERY.md']) {
  const source = path.join(docsRoot, doc); if (fs.existsSync(source)) fs.copyFileSync(source, path.join(out, doc));
}

const walkOut = (dir) => { let files = 0; let bytes = 0; for (const item of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, item.name); if (item.isFile()) { files++; bytes += fs.statSync(p).size; } else { const sub = walkOut(p); files += sub.files; bytes += sub.bytes; } } return { files, bytes }; };
const total = walkOut(out);
console.log(JSON.stringify({ output: out, files: total.files, bytes: total.bytes, megabytes: Number((total.bytes / 1024 / 1024).toFixed(3)), shellFiles, shellBytes }, null, 2));
