/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import { MAX_BLACK_RULES } from '../shared/constants';
import type { BlacklistRuleView } from '../shared/types';
import { intToIpv4, ipv4ToInt, isValidIpv4, type Parsed } from '../shared/validation';

export interface BlacklistRange { lo: number; hi: number; text: string; range: string; }
type Rule = { id: number; lo: number; hi: number; text: string; range: string; note: string; mapId: number; hits: number; createdAt: number };

function normalizeFullWidth(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0)!;
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
    else if (code === 0x3000) out += ' ';
    else out += ch;
  }
  return out.trim();
}

function prefixRange(base: number, bits: number): { lo: number; hi: number } {
  if (bits <= 0) return { lo: 0, hi: 0xffffffff };
  if (bits >= 32) return { lo: base >>> 0, hi: base >>> 0 };
  const hostMask = (2 ** (32 - bits) - 1) >>> 0;
  const lo = (base & (~hostMask >>> 0)) >>> 0;
  return { lo, hi: (lo | hostMask) >>> 0 };
}

function formatRange(lo: number, hi: number): string {
  if (lo === 0 && hi === 0xffffffff) return uiText("全部 IPv4 地址");
  const xor = (lo ^ hi) >>> 0;
  if (xor === 0) return intToIpv4(lo);
  const prefix = Math.clz32(xor);
  const hostBits = 32 - prefix;
  const hostMask = hostBits === 32 ? 0xffffffff : ((2 ** hostBits - 1) >>> 0);
  if ((lo & hostMask) === 0 && (hi & hostMask) === hostMask) return `${intToIpv4(lo)}/${prefix}`;
  return `${intToIpv4(lo)} - ${intToIpv4(hi)}`;
}

export function parseBlacklistRule(input: string): Parsed<BlacklistRange> {
  const text = normalizeFullWidth(input ?? '');
  if (!text) return { ok: false, error: uiText("规则为空") };
  if (text.includes(':') || text === '****') {
    return { ok: false, error: uiText("只支持 IPv4 网段，例如 113.75.*.*；屏蔽全部写 0.0.0.0/0") };
  }
  let lo = 0; let hi = 0;
  if (text.includes('-')) {
    if (text.includes('/')) return { ok: false, error: uiText("范围里不能再带 /") };
    const dash = text.indexOf('-');
    const left = text.slice(0, dash).trim();
    const right = text.slice(dash + 1).trim();
    if (!left || !right) return { ok: false, error: uiText("范围的起止地址都要写全") };
    if (!isValidIpv4(left) || !isValidIpv4(right)) return { ok: false, error: uiText("IPv4 地址格式错误（范围两端都要写全）") };
    lo = ipv4ToInt(left); hi = ipv4ToInt(right);
    if (lo > hi) return { ok: false, error: uiText("范围起点不能大于终点") };
    return { ok: true, value: { lo, hi, text, range: formatRange(lo, hi) } };
  }
  if (text.includes('/')) {
    const slash = text.indexOf('/');
    if (text.indexOf('/', slash + 1) !== -1) return { ok: false, error: uiText("/ 后面只能是 0-32 的数字") };
    const left = text.slice(0, slash).trim();
    const bitsText = text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(bitsText)) return { ok: false, error: uiText("/ 后面只能是 0-32 的数字") };
    const bits = Number(bitsText);
    if (bits > 32) return { ok: false, error: uiText("IPv4 前缀长度必须在 0-32 之间") };
    if (!isValidIpv4(left)) return { ok: false, error: uiText("IPv4 地址格式错误") };
    const range = prefixRange(ipv4ToInt(left), bits);
    return { ok: true, value: { ...range, text, range: formatRange(range.lo, range.hi) } };
  }
  const parts = text.split('.');
  let partsCount = 0;
  let wildcard = false;
  let base = 0;
  for (const part of parts) {
    if (part === '*') { wildcard = true; continue; }
    if (wildcard) return { ok: false, error: uiText("* 只能出现在末尾，例如 113.75.*.*") };
    if (!/^\d{1,3}$/.test(part)) return { ok: false, error: uiText("IPv4 规则里只能有数字、点和 *") };
    const n = Number(part);
    if (n > 255) return { ok: false, error: uiText("IPv4 每段必须在 0-255 之间") };
    if (partsCount >= 4) return { ok: false, error: uiText("IPv4 地址最多四段") };
    base = ((base * 256) + n) >>> 0;
    partsCount++;
  }
  if (partsCount === 0) {
    if (!wildcard) return { ok: false, error: uiText("规则无法识别") };
    return { ok: true, value: { lo: 0, hi: 0xffffffff, text, range: uiText("全部 IPv4 地址") } };
  }
  // 少写/通配的尾部段在地址中必须落在低字节：113.75 要补成 113.75.0.0 再套 /16。
  base = (base * (256 ** (4 - partsCount))) >>> 0;
  const range = prefixRange(base, partsCount * 8);
  return { ok: true, value: { ...range, text, range: formatRange(range.lo, range.hi) } };
}

export class Blacklist {
  private rules: Rule[] = [];
  private nextId = 1;
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  addManual(input: string): Parsed<Rule> {
    const parsed = parseBlacklistRule(input);
    if (!parsed.ok) return parsed;
    const { lo, hi, text, range } = parsed.value;
    if (this.rules.some((r) => r.lo === lo && r.hi === hi)) {
      return { ok: false, error: uiText("该规则已存在（地址范围完全相同）") };
    }
    if (this.rules.length >= MAX_BLACK_RULES) return { ok: false, error: uiText("规则数量已达上限，请先删除旧规则") };
    const rule: Rule = { id: this.nextId++, lo, hi, text, range, note: '', mapId: 0, hits: 0, createdAt: this.now() };
    this.rules.push(rule);
    return { ok: true, value: rule };
  }

  /** BT 反吸血自动封禁：只检查和同一作用域内的规则，返回 null 表示已覆盖或已满。 */
  addAuto(ip: string, mapId: number, note: string): Rule | null {
    if (!isValidIpv4(ip)) return null;
    const n = ipv4ToInt(ip);
    if (this.covers(n, mapId)) return null;
    if (this.rules.length >= MAX_BLACK_RULES) return null;
    const rule: Rule = { id: this.nextId++, lo: n, hi: n, text: ip, range: formatRange(n, n), note, mapId, hits: 0, createdAt: this.now() };
    this.rules.push(rule);
    return rule;
  }

  delete(id: number): boolean {
    const idx = this.rules.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this.rules.splice(idx, 1);
    return true;
  }

  clear(): number {
    const count = this.rules.length;
    this.rules = [];
    return count;
  }

  match(ip: string, mapId: number): Rule | null {
    if (!isValidIpv4(ip)) return null;
    const n = ipv4ToInt(ip);
    for (const rule of this.rules) {
      if (rule.mapId !== 0 && rule.mapId !== mapId) continue;
      if (n < rule.lo || n > rule.hi) continue;
      rule.hits++;
      return rule;
    }
    return null;
  }

  covers(ipOrNumber: string | number, mapId: number): boolean {
    const n = typeof ipOrNumber === 'number' ? ipOrNumber >>> 0 : (isValidIpv4(ipOrNumber) ? ipv4ToInt(ipOrNumber) : -1);
    if (n < 0) return false;
    return this.rules.some((r) => (r.mapId === 0 || r.mapId === mapId) && n >= r.lo && n <= r.hi);
  }

  snapshot(): BlacklistRuleView[] {
    return this.rules.map((r) => ({
      id: r.id, rule: r.text, range: r.range, hits: r.hits, note: r.note, mapId: r.mapId, createdAt: r.createdAt,
    }));
  }

  size(): number { return this.rules.length; }
}

export { formatRange };
