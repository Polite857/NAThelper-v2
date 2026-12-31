/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import fs from 'node:fs';
import path from 'node:path';
import type { NotifyScriptChoices, NotifyScriptOption } from '../shared/types';
import { resolveNotifyScriptPath } from './notification';

export const NOTIFY_SCRIPT_EXTENSIONS = ['.py', '.cmd', '.bat', '.exe'] as const;

export function isNotifyScriptPath(filePath: string): boolean {
  return (NOTIFY_SCRIPT_EXTENSIONS as readonly string[]).includes(path.extname(filePath).toLowerCase());
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function extractDescription(text: string, ext: string): string | null {
  if (ext === '.py') {
    const doc = /(?:^|\r?\n)[ \t]*(?:[rRuUbB]{0,2})("""|''')([\s\S]*?)\1/.exec(text);
    if (doc) {
      const line = doc[2].split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0);
      if (line) return line;
    }
    for (const raw of text.split(/\r?\n/).slice(0, 40)) {
      const trimmed = raw.trim();
      if (!trimmed.startsWith('#')) continue;
      const comment = trimmed.replace(/^#+\s*/, '').trim();
      if (!comment || /^[-*]\*\s*(coding|encoding)/i.test(comment) || /^!\/?usr/i.test(comment) || /^coding[:=]/i.test(comment)) continue;
      return comment;
    }
  } else if (ext === '.cmd' || ext === '.bat') {
    for (const raw of text.split(/\r?\n/).slice(0, 40)) {
      const trimmed = raw.trim();
      if (!trimmed || /^@?echo\s+off$/i.test(trimmed)) continue;
      const match = /^(?:@?rem\b|::)\s*(.*)$/i.exec(trimmed);
      if (match && match[1].trim()) return match[1].trim();
    }
  }
  return null;
}

function describeFile(filePath: string, size: number): string {
  const ext = path.extname(filePath).toLowerCase();
  const kind = ext === '.py' ? uiText("Python 通知脚本") : ext === '.exe' ? uiText("EXE 通知程序") : uiText("批处理通知脚本");
  if (ext !== '.exe') {
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(Math.min(8192, Math.max(1, size)));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, read).toString('utf8').replace(/^\uFEFF/, '');
      const found = extractDescription(text, ext);
      if (found) return found.length > 180 ? `${found.slice(0, 177)}…` : found;
    } catch { /* fall through to a size description */ }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  }
  return `${kind} · ${formatSize(size)}`;
}

function inspectFile(filePath: string, source: NotifyScriptOption['source']): NotifyScriptOption {
  const name = path.basename(filePath);
  let exists = false; let valid = false; let description = ''; let error: string | undefined;
  try {
    const st = fs.statSync(filePath);
    exists = st.isFile();
    if (!exists) error = uiText("不是普通文件");
    else if (!isNotifyScriptPath(filePath)) error = uiText("不支持的文件类型（仅 .py / .cmd / .bat / .exe）");
    else if (st.size <= 0) error = uiText("脚本文件为空");
    else {
      // 试读开头，权限不足/加载失败必须在列表里明确显示，而不是伪装成可用脚本。
      const fd = fs.openSync(filePath, 'r');
      try { const probe = Buffer.alloc(1); fs.readSync(fd, probe, 0, 1, 0); } finally { fs.closeSync(fd); }
      description = describeFile(filePath, st.size);
      valid = true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    exists = exists && code !== 'ENOENT';
    error = code === 'ENOENT' ? uiText("文件不存在") : uiText("无法读取脚本: {0}", { 0: err instanceof Error ? err.message : String(err) });
  }
  if (!description) description = error ?? uiText("通知脚本");
  return { path: filePath, name, description, exists, valid, isAuto: false, selected: false, current: false, source, ...(error ? { error } : {}) };
}

export interface BuildNotifyChoicesParams {
  baseDir: string;
  mappingId: number | null;
  mappingName: string;
  currentPath: string;
  effectivePath: string;
  effectiveSource: 'configured' | 'auto' | 'none';
  referencedPaths?: string[];
}

export function sameNotifyPath(a: string, b: string): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** 枚举可选通知脚本：自动、脚本目录顶层、当前配置与历史引用（含已失效路径）。只读，不执行任何脚本。 */
export function buildNotifyScriptChoices(params: BuildNotifyChoicesParams): NotifyScriptChoices {
  const configured = resolveNotifyScriptPath(params.currentPath, params.baseDir) ?? '';
  const effective = params.effectivePath ? path.resolve(params.effectivePath) : '';
  const options: NotifyScriptOption[] = [];
  const seen = new Set<string>();
  const add = (option: NotifyScriptOption) => {
    const key = option.path.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    option.selected = option.isAuto ? configured === '' : sameNotifyPath(option.path, configured);
    option.current = option.isAuto ? params.effectiveSource === 'auto' : sameNotifyPath(option.path, effective);
    options.push(option);
  };

  add({
    path: '', name: uiText("自动按端口查找"), isAuto: true, exists: true, valid: true, selected: false, current: false, source: 'auto',
    description: uiText("不指定固定文件：按服务端口 → 本地端口依次查找 .py / .cmd / .bat / .exe"),
  });

  const directoryPaths: string[] = [];
  try {
    for (const entry of fs.readdirSync(params.baseDir, { withFileTypes: true })) {
      if (!entry.isFile() || !isNotifyScriptPath(entry.name)) continue;
      directoryPaths.push(path.join(params.baseDir, entry.name));
    }
    directoryPaths.sort((a, b) => path.basename(a).localeCompare(path.basename(b), 'zh-CN', { numeric: true }));
  } catch { /* 脚本目录不存在时仅展示已配置/历史路径 */ }
  for (const filePath of directoryPaths) add(inspectFile(path.resolve(filePath), 'directory'));

  if (configured) {
    const found = options.find((option) => sameNotifyPath(option.path, configured));
    if (found) found.source = 'configured';
    else add(inspectFile(configured, 'configured'));
  }

  for (const raw of params.referencedPaths ?? []) {
    const resolved = resolveNotifyScriptPath(raw, params.baseDir);
    if (!resolved || seen.has(resolved.toLowerCase())) continue;
    add(inspectFile(resolved, 'history'));
  }

  // 失效的当前配置永远留在列表里并带错误，不能用“列表里没出现”掩盖它。
  if (configured) {
    const option = options.find((candidate) => sameNotifyPath(candidate.path, configured));
    if (option && !option.exists && option.source === 'directory') { option.source = 'missing'; }
  }

  let effectiveExists = false;
  if (effective) { try { effectiveExists = fs.statSync(effective).isFile(); } catch { effectiveExists = false; } }
  return {
    mappingId: params.mappingId, mappingName: params.mappingName, configuredPath: configured, effectivePath: effective,
    source: params.effectiveSource, effectiveExists, options,
  };
}
