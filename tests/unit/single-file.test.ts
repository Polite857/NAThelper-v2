/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');
const distV2 = path.join(root, 'dist-v2');
const names = ['NAThelper-x64.exe', 'NAThelper-x86.exe', 'NAThelper-NoNode-x64.exe', 'NAThelper-NoNode-x86.exe'];

function peInfo(buf: Buffer) {
  const pe = buf.readUInt32LE(0x3c);
  return { machine: buf.readUInt16LE(pe + 4), subsystem: buf.readUInt16LE(pe + 24 + 68) };
}

describe('v2.0.0 绿色单文件与 GPLv3 交付物', () => {
  it('package.json 版本与许可证、完整 GPLv3 LICENSE 一致', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.version).toBe('2.0.0');
    expect(pkg.license).toBe('GPL-3.0-only');
    expect(pkg.scripts['build:v2']).toBe('node scripts/build-v2.mjs');
    const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8');
    expect(license).toContain('GNU GENERAL PUBLIC LICENSE');
    expect(license).toContain('Version 3, 29 June 2007');
    expect(license.length).toBeGreaterThan(30000);
  });

  it('四个精确命名 EXE 的 PE 头、内嵌 NATHPAK1 负载与哈希一致', () => {
    const info = JSON.parse(fs.readFileSync(path.join(distV2, 'build-info.json'), 'utf8'));
    const sums = fs.readFileSync(path.join(distV2, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
    expect(info.appVersion).toBe('2.0.0');
    expect(info.license).toBe('GPL-3.0-only');
    expect(info.artifacts.map((a: any) => a.file)).toEqual(names);
    for (const artifact of info.artifacts) {
      const file = path.join(distV2, artifact.file);
      expect(fs.existsSync(file)).toBe(true);
      const buf = fs.readFileSync(file);
      expect(buf.length).toBe(artifact.bytes);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      expect(sha).toBe(artifact.sha256);
      expect(sums).toContain(sha + '  ' + artifact.file);
      const pe = peInfo(buf);
      expect(pe.machine).toBe(artifact.arch === 'x64' ? 0x8664 : 0x14c);
      expect(pe.subsystem).toBe(2); // GUI
      expect(pe.machine).toBe(artifact.pe.machine === '0x8664' ? 0x8664 : 0x14c);
      // 12 字节尾部：NATHPAK1 + UInt32LE 长度
      const footer = buf.subarray(buf.length - 12);
      expect(footer.toString('ascii', 0, 8)).toBe('NATHPAK1');
      const payloadLen = footer.readUInt32LE(8);
      expect(payloadLen).toBeGreaterThan(100000);
      const payload = zlib.gunzipSync(buf.subarray(buf.length - 12 - payloadLen, buf.length - 12));
      expect(payload.toString('ascii', 0, 8)).toBe('NATHPAK1');
      const entryCount = payload.readUInt32LE(8);
      expect(entryCount).toBeGreaterThan(20);
      expect(payload.includes(Buffer.from('app/dist/main/main.js'))).toBe(true);
      expect(payload.includes(Buffer.from('node/node.exe'))).toBe(artifact.nodeBundled);
    }
  });

  it('C# 外壳中英字典键一致且无空值', () => {
    const src = fs.readFileSync(path.join(root, 'shell', 'Localization.cs'), 'utf8');
    const zh = src.slice(src.indexOf('Dictionary<string, string> ZH'), src.indexOf('private static readonly Dictionary<string, string> EN'));
    const en = src.slice(src.indexOf('private static readonly Dictionary<string, string> EN'), src.indexOf('public static string Fmt'));
    const keys = (block: string) => [...block.matchAll(/\["([^"]+)"\]\s*=\s*"([^"]*)"/g)].map((m) => [m[1], m[2]] as const);
    const zhEntries = keys(zh), enEntries = keys(en);
    expect(zhEntries.length).toBeGreaterThan(20);
    expect(enEntries.map(([k]) => k).sort()).toEqual(zhEntries.map(([k]) => k).sort());
    for (const [, value] of enEntries) expect(value.length).toBeGreaterThan(0);
  });

  it('C# 外壳支持 --lang 命令行覆盖并同步托盘/文件语言', () => {
    const loc = fs.readFileSync(path.join(root, 'shell', 'Localization.cs'), 'utf8');
    const prog = fs.readFileSync(path.join(root, 'shell', 'Program.cs'), 'utf8');
    expect(loc).toContain('GetCommandLineArgs()');
    expect(loc).toContain('--lang=');
    expect(prog).toContain('SyncLangFromDisk()');
    expect(prog).toContain('client.Send(request)');
    expect(prog).not.toContain('client.SendAsync(request)');
  });

  it('HTML 静态文案全部带 data-i18n 标记并提供英文', () => {
    const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
    const en = JSON.parse(fs.readFileSync(path.join(root, 'src', 'shared', 'i18n-en.ts'), 'utf8')
      .replace(/^[\s\S]*?=\s*/, '').replace(/;\s*$/, ''));
    const keys = [...html.matchAll(/data-i18n(?:-[a-z-]+)?="(ui\.html\.\d+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(100);
    for (const key of keys) {
      expect(UI_ZH_KEY_EXISTS(key, en)).toBe(true);
      if (key !== 'ui.html.4') expect(/[\u4e00-\u9fff]/.test(en[key])).toBe(false);
    }
  });
});

function UI_ZH_KEY_EXISTS(key: string, en: Record<string, string>) {
  return typeof en[key] === 'string' && en[key].length > 0;
}
