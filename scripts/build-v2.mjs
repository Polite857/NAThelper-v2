/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const outDir = path.join(root, 'dist-v2');
const stageRoot = path.join(outDir, 'stage');
const payloadDir = path.join(outDir, 'payload');
const nodeTemplates = {
  x64: process.env.NATHELPER_NODE_TEMPLATE_X64 || path.resolve(root, '..', 'dmodem-ts-installer/out/node-legacy/x64/node-v24.24.0-win-x64/node.exe'),
  x86: process.env.NATHELPER_NODE_TEMPLATE_X86 || path.resolve(root, '..', 'dmodem-ts-installer/out/node-legacy/x86/node-v24.24.0-win-x86/node.exe'),
};
const minNodeVersion = '20.12.0';
const appVersion = '2.0.1';

function run(command, args, cwd = root) {
  // 仅 npm(.cmd) 需要 shell；dotnet 直接执行，避免参数被 shell 拼接注入。
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: command === 'npm' });
  if (result.status !== 0) throw new Error(`Command failed: ${command} ${args.join(' ')} (exit ${result.status})`);
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

function writePayload(targetFile, entries) {
  const chunks = [Buffer.from('NATHPAK1', 'ascii')];
  const count = Buffer.alloc(4); count.writeUInt32LE(entries.length); chunks.push(count);
  for (const [name, filePath] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const lenName = Buffer.alloc(2); lenName.writeUInt16LE(nameBuf.length);
    const data = fs.readFileSync(filePath);
    const lenData = Buffer.alloc(4); lenData.writeUInt32LE(data.length);
    chunks.push(lenName, nameBuf, lenData, data);
  }
  const raw = Buffer.concat(chunks);
  const gz = zlib.gzipSync(raw, { level: 9 });
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, gz);
  return { rawBytes: raw.length, gzipBytes: gz.length, entries: entries.length };
}

function peInfo(exePath) {
  const buf = fs.readFileSync(exePath);
  const peOffset = buf.readUInt32LE(0x3c);
  const machine = buf.readUInt16LE(peOffset + 4);
  const optionalOffset = peOffset + 24;
  const magic = buf.readUInt16LE(optionalOffset);
  const subsystemOffset = optionalOffset + 68;
  const subsystem = buf.readUInt16LE(subsystemOffset);
  const subsystemVersion = buf.readUInt16LE(subsystemOffset - 20) + '.' + buf.readUInt16LE(subsystemOffset - 18);
  return { machine: '0x' + machine.toString(16), subsystem, subsystemVersion, size: buf.length };
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function main() {
  console.log('[v2] 1/4 build TypeScript + Vite renderer');
  run('npm', ['run', 'build']);
  const rendererDir = path.join(dist, 'renderer');
  const appFiles = walkFiles(rendererDir, rendererDir).filter((f) => f.endsWith('.html') || f.endsWith('.js') || f.endsWith('.css') || f.endsWith('.svg') || f.endsWith('.png'));
  const mainFiles = walkFiles(path.join(dist, 'main'), dist).filter((f) => f.endsWith('.js'));
  const coreFiles = walkFiles(path.join(dist, 'core'), dist).filter((f) => f.endsWith('.js'));
  const sharedFiles = walkFiles(path.join(dist, 'shared'), dist).filter((f) => f.endsWith('.js'));
  const appEntries = [];
  for (const f of [...mainFiles, ...coreFiles, ...sharedFiles]) appEntries.push(['app/dist/' + f, path.join(dist, f)]);
  for (const f of appFiles) appEntries.push(['app/dist/renderer/' + f, path.join(rendererDir, f)]);
  if (appEntries.length < 20) throw new Error('Compiled TS app files missing');

  console.log('[v2] 2/4 pack NATHPAK1 payloads');
  const payloads = {};
  payloads.nonode = writePayload(path.join(payloadDir, 'payload-nonode.bin.gz'), appEntries);
  for (const arch of ['x64', 'x86']) {
    const nodeExe = nodeTemplates[arch];
    if (!fs.existsSync(nodeExe)) throw new Error('Node template missing: ' + nodeExe + ' (set NATHELPER_NODE_TEMPLATE_' + arch.toUpperCase() + ' to override)');
    payloads[arch] = writePayload(path.join(payloadDir, `payload-node-${arch}.bin.gz`), [
      ...appEntries, ['node/node.exe', nodeExe],
    ]);
  }

  console.log('[v2] 3/4 publish 4 self-contained single-file EXEs');
  fs.mkdirSync(outDir, { recursive: true });
  const targets = [
    { name: 'NAThelper-x64.exe', rid: 'win-x64', arch: 'x64', payload: 'x64', requirements: 'Windows 10 1809+ x64 + WebView2 Runtime; Node.js 24.24.0 embedded' },
    { name: 'NAThelper-x86.exe', rid: 'win-x86', arch: 'x86', payload: 'x86', requirements: 'Windows 10 1809+ x86 or x64 (WOW64) + WebView2 Runtime; Node.js 24.24.0 embedded' },
    { name: 'NAThelper-NoNode-x64.exe', rid: 'win-x64', arch: 'x64', payload: 'nonode', requirements: 'Windows 10 1809+ x64 + WebView2 Runtime + Node.js >= ' + minNodeVersion },
    { name: 'NAThelper-NoNode-x86.exe', rid: 'win-x86', arch: 'x86', payload: 'nonode', requirements: 'Windows 10 1809+ x86 or x64 (WOW64) + WebView2 Runtime + Node.js >= ' + minNodeVersion },
  ];
  const results = [];
  const onlyTargets = (process.env.NATHELPER_V2_TARGETS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const target of targets.filter((t) => onlyTargets.length === 0 || onlyTargets.includes(t.name))) {
    const assemblyName = target.name.replace(/\.exe$/, '');
    const stage = path.join(stageRoot, assemblyName);
    fs.rmSync(stage, { recursive: true, force: true });
    const payloadFile = path.join(payloadDir, path.basename(target.payload === 'nonode' ? 'payload-nonode.bin.gz' : `payload-node-${target.payload}.bin.gz`));
    console.log('[v2] publishing ' + target.name);
    run('dotnet', [
      'publish', 'shell/NAThelperShell.csproj', '-c', 'Release',
      '-r', target.rid, '--self-contained', 'true',
      '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
      '-p:EnableCompressionInSingleFile=true', '-p:DebugType=none',
      '-p:PlatformTarget=' + target.arch, '-p:RuntimeIdentifier=' + target.rid,
      '-p:AssemblyName=' + assemblyName,
      '-o', stage,
    ]);
    const source = path.join(stage, target.name);
    if (!fs.existsSync(source)) throw new Error('Missing published EXE: ' + source);
    const dest = path.join(outDir, target.name);
    const payloadBytes = fs.readFileSync(payloadFile);
    const footer = Buffer.alloc(12);
    Buffer.from('NATHPAK1', 'ascii').copy(footer, 0);
    footer.writeUInt32LE(payloadBytes.length, 8);
    fs.writeFileSync(dest, Buffer.concat([fs.readFileSync(source), payloadBytes, footer]));
    const pe = peInfo(dest);
    const expectedMachine = target.arch === 'x64' ? '0x8664' : '0x14c';
    if (pe.machine !== expectedMachine || pe.subsystem !== 2) throw new Error('PE header mismatch for ' + target.name + ': ' + JSON.stringify(pe));
    results.push({
      file: target.name,
      bytes: pe.size,
      sha256: sha256(dest),
      builtAt: new Date().toISOString(),
      arch: target.arch,
      rid: target.rid,
      nodeBundled: target.payload !== 'nonode',
      minNodeVersion: target.payload === 'nonode' ? minNodeVersion : null,
      requirements: target.requirements,
      pe,
      payload: payloads[target.payload],
    });
  }

  console.log('[v2] 4/4 metadata');
  const info = {
    appVersion,
    license: 'GPL-3.0-only',
    embeddedNodeVersion: '24.24.0',
    nodeLegacyTemplates: nodeTemplates,
    payloadFormat: 'NATHPAK1 + gzip appended to EXE with 12-byte NATHPAK1/<u32 length> footer, extracted to %TEMP%/NAThelper-v2.0.1-<pid>-<rand> and cleaned on exit',
    artifacts: results,
  };
  fs.writeFileSync(path.join(outDir, 'build-info.json'), JSON.stringify(info, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), results.map((r) => `${r.sha256}  ${r.file}`).join('\n') + '\n', 'utf8');
  console.log(JSON.stringify(results.map((r) => ({ file: r.file, bytes: r.bytes, sha256: r.sha256, pe: r.pe })), null, 2));
}

main();
