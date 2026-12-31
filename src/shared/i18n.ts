/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { EN } from './i18n-en';
import { UI_ZH } from './i18n-ui';

export type UiLang = 'zh-CN' | 'en';

let currentLang: UiLang = 'zh-CN';
const listeners = new Set<(lang: UiLang) => void>();

export function normalizeUiLang(value: unknown): UiLang | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v.startsWith('zh')) return 'zh-CN';
  if (v === 'en' || v.startsWith('en-')) return 'en';
  return null;
}

/** LCID / LANGID 主语言 ID 为 4（0x04）即中文系（2052/1028/3076/4100/5124）。 */
export function langFromLcid(value: unknown): UiLang | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const isHex = /^(0x)?[0-9a-f]+$/i.test(raw);
  const isDec = /^\d+$/.test(raw);
  if (!isHex && !isDec) return null;
  const dec = isDec ? Number.parseInt(raw, 10) : NaN;
  const hex = isHex ? Number.parseInt(raw.replace(/^0x/i, ''), 16) : NaN;
  if ((Number.isFinite(dec) && (dec & 0x3ff) === 4) || (Number.isFinite(hex) && (hex & 0x3ff) === 4)) return 'zh-CN';
  if (Number.isFinite(dec) || Number.isFinite(hex)) return 'en';
  return null;
}

export function langFromLocale(value: unknown): UiLang | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v.startsWith('zh')) return 'zh-CN';
  if (v.startsWith('en')) return 'en';
  return null;
}

export interface ResolveUiLangInput {
  env?: unknown;
  args?: string[];
  settings?: unknown;
  file?: unknown;
  system?: unknown;
}

/** 优先级：环境变量 / 命令行 > 用户设置 > ui-lang.txt > 系统语言 > 简体中文。 */
export function resolveUiLang(input: ResolveUiLangInput): UiLang {
  const fromEnv = normalizeUiLang(input.env);
  if (fromEnv) return fromEnv;
  for (const arg of input.args ?? []) {
    const match = /^--lang[= ](.+)$/i.exec(arg);
    if (match) {
      const fromArg = normalizeUiLang(match[1]);
      if (fromArg) return fromArg;
    }
  }
  const fromSettings = normalizeUiLang(input.settings);
  if (fromSettings) return fromSettings;
  const fromFile = normalizeUiLang(input.file);
  if (fromFile) return fromFile;
  const fromSystem = normalizeUiLang(input.system) ?? langFromLcid(input.system) ?? langFromLocale(input.system);
  if (fromSystem) return fromSystem;
  return 'zh-CN';
}

/** 检测系统语言（Intl 在 Windows WebView2 / Node 中均取自用户区域设置）。 */
export function detectSystemUiLang(): UiLang {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    const lang = langFromLocale(locale);
    if (lang) return lang;
  } catch { /* ignore */ }
  return 'zh-CN';
}

export function getUiLang(): UiLang { return currentLang; }

export function setUiLang(lang: UiLang): void {
  const next = normalizeUiLang(lang) ?? 'zh-CN';
  if (next === currentLang) return;
  currentLang = next;
  for (const listener of listeners) listener(next);
}

export function onUiLangChange(listener: (lang: UiLang) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function initUiLang(input: ResolveUiLangInput): UiLang {
  const lang = resolveUiLang({ ...input, system: input.system ?? detectSystemUiLang() });
  setUiLang(lang);
  return lang;
}

function substitute(template: string, params?: Record<string, string | number | null | undefined>): string {
  if (!params) return template;
  return template.replace(/\{(\d+|[a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match);
}

/** 兜底短语表：处理外部（如 Windows/Node）中文报错，保证英文界面不残留中文。 */
const FALLBACK_PHRASES: [string, string][] = [
  ['找不到指定的文件', 'File not found'], ['找不到指定的模块', 'Module not found'],
  ['拒绝访问', 'Access denied'], ['另一个程序正在使用此文件', 'The file is in use by another process'],
  ['系统找不到指定的路径', 'The specified path was not found'], ['无效的参数', 'Invalid argument'],
  ['文件名、目录名或卷标语法不正确', 'The filename, directory name, or volume label syntax is incorrect'],
  ['由于目标计算机积极拒绝，无法连接', 'Connection refused by target computer'],
  ['连接超时', 'Connection timed out'], ['网络不可达', 'Network unreachable'],
  ['主机不存在', 'Host not found'], ['远程主机强迫关闭了一个现有的连接', 'Remote host closed an existing connection'],
  ['通常每个套接字地址只允许使用一次', 'Only one usage of each socket address is normally permitted'],
  ['命令', 'command'], ['失败', 'failed'], ['错误', 'error'], ['超时', 'timed out'],
  ['不存在', 'does not exist'], ['无效', 'invalid'], ['权限', 'permission'],
  ['文件', 'file'], ['目录', 'directory'], ['端口', 'port'], ['服务', 'service'],
  ['连接', 'connection'], ['地址', 'address'], ['脚本', 'script'], ['映射', 'mapping'],
  ['通知', 'notification'], ['本地', 'local'], ['公网', 'public'], ['外部', 'external'],
  ['启动', 'start'], ['停止', 'stop'], ['读取', 'read'], ['写入', 'write'], ['解析', 'resolve'],
];

function fallbackEnglish(text: string): string {
  let out = text;
  for (const [zh, en] of FALLBACK_PHRASES) out = out.split(zh).join(en);
  return out;
}

interface TemplatePair { zhRe: RegExp; enRe: RegExp; zhTemplate: string; enTemplate: string; order: string[]; }
function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function makeRe(template: string): RegExp {
  const parts = template.split(/(\{\d+\})/g);
  let pattern = '^';
  for (const part of parts) pattern += /^\{\d+\}$/.test(part) ? '(.*?)' : escapeRe(part);
  return new RegExp(pattern + '$', 's');
}
const TEMPLATES: TemplatePair[] = [];
for (const [zhTemplate, enTemplate] of Object.entries(EN)) {
  if (!/\{\d+\}/.test(zhTemplate)) continue;
  // 跳过 {0}{1} 这类无字面量的泛匹配模板，避免吞掉整句日志。
  if (zhTemplate.replace(/\{\d+\}/g, '').trim().length < 3) continue;
  const order = [...new Set([...zhTemplate.matchAll(/\{(\d+)\}/g)].map((m) => m[1]))];
  TEMPLATES.push({ zhRe: makeRe(zhTemplate), enRe: makeRe(enTemplate), zhTemplate, enTemplate, order });
}
TEMPLATES.sort((a, b) =>
  b.zhTemplate.replace(/\{\d+\}/g, '').length - a.zhTemplate.replace(/\{\d+\}/g, '').length);
function substituteCaptured(template: string, order: string[], captured: string[]): string {
  let i = 0;
  return template.replace(/\{(\d+)\}/g, (match, key: string) => {
    const idx = order.indexOf(key);
    return idx >= 0 && idx < captured.length ? captured[idx] : match;
  });
}
function fromZhTemplate(text: string): string | null {
  for (const pair of TEMPLATES) {
    const m = pair.zhRe.exec(text);
    if (m) return substituteCaptured(pair.enTemplate, pair.order, m.slice(1));
  }
  return null;
}
function fromEnTemplate(text: string): string | null {
  for (const pair of TEMPLATES) {
    const m = pair.enRe.exec(text);
    if (m) return substituteCaptured(pair.zhTemplate, pair.order, m.slice(1));
  }
  return null;
}

/** 以中文原文作为键，英文模式查字典；支持已代入占位符的日志整句与语序重排。 */
export function uiText(zh: string, params?: Record<string, string | number | null | undefined>): string {
  if (currentLang === 'en') {
    const en = EN[zh];
    if (en !== undefined) return substitute(en, params);
    const matched = fromZhTemplate(zh);
    if (matched) return matched;
    return substitute(fallbackEnglish(zh), params);
  }
  return substitute(zh, params);
}

/** UI 专用键（统一加 ui. 前缀，避免与中文原文键冲突）。 */
export function t(key: string, params?: Record<string, string | number | null | undefined>): string {
  const full = key.startsWith('ui.') ? key : 'ui.' + key;
  if (currentLang === 'en') {
    const en = EN[full];
    if (en !== undefined) return substitute(en, params);
  }
  return substitute(UI_ZH[full] ?? key, params);
}

export function missingEnglishKeys(keys: string[]): string[] {
  return keys.filter((key) => EN[key] === undefined);
}

const EN_TO_ZH: Record<string, string> = Object.create(null);
for (const [zh, en] of Object.entries(EN)) {
  if (EN_TO_ZH[en] === undefined) EN_TO_ZH[en] = zh;
}

/** 把已翻译的英文文案还原为规范中文，供日志存储与语言切换后重译。 */
export function canonicalText(text: string): string {
  return fromEnTemplate(text) ?? EN_TO_ZH[text] ?? text;
}