/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from './i18n';
import { FALLBACK_STUN_PORT, MAX_MAPPINGS } from './constants';
import type { Protocol } from './types';

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parsePort(text: string | number | null | undefined): number | null {
  if (text === null || text === undefined) return null;
  const s = String(text).trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const value = Number(s);
  return value >= 1 && value <= 65535 ? value : null;
}

export function parseStunEndpoint(text: string): Parsed<{ host: string; port: number }> {
  const raw = (text ?? '').trim();
  if (!raw) return { ok: false, error: uiText("STUN 服务器不能为空") };
  const colonCount = (raw.match(/:/g) ?? []).length;
  if (colonCount > 1) {
    return { ok: false, error: uiText("暂不支持 IPv6 形式的 STUN 地址，请使用 IPv4 或域名:端口") };
  }
  let host = raw;
  let port = FALLBACK_STUN_PORT;
  if (colonCount === 1) {
    const idx = raw.indexOf(':');
    host = raw.slice(0, idx).trim();
    const portText = raw.slice(idx + 1).trim();
    const parsed = parsePort(portText);
    if (parsed === null) return { ok: false, error: uiText("STUN 端口无效（应为 1-65535）") };
    port = parsed;
  }
  if (!host) return { ok: false, error: uiText("STUN 服务器地址不能为空") };
  if (host.length > 127) return { ok: false, error: uiText("STUN 服务器地址过长") };
  if (/\s/.test(host)) return { ok: false, error: uiText("STUN 服务器地址格式无效") };
  return { ok: true, value: { host, port } };
}

export function normalizeBackendHost(text: string): string {
  const host = (text ?? '').trim();
  return host || '127.0.0.1';
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export function isValidIpv4(text: string): boolean {
  const parts = text.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

export function ipv4ToInt(text: string): number {
  if (!isValidIpv4(text)) throw new Error(uiText("无效的 IPv4 地址: {0}", { 0: text }));
  return text.split('.').reduce((acc, part) => ((acc * 256) + Number(part)) >>> 0, 0) >>> 0;
}

export function intToIpv4(value: number): string {
  const n = value >>> 0;
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

export function isPublicIpv4(text: string): boolean {
  if (!isValidIpv4(text)) return false;
  const n = ipv4ToInt(text);
  const a = (n >>> 24) & 255;
  const b = (n >>> 16) & 255;
  const c = (n >>> 8) & 255;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 共享地址
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/** 路由键一定包含协议。旧 C 版曾在 UDP 接收路径只按端口查映射，导致 TCP/20000 数据
 * 被送进 UDP/20000；这里的契约是协议 + 端口永远共同决定目标。 */
export function mappingKey(protocol: Protocol, port: number): string {
  return `${protocol}:${port}`;
}

export function splitMappingKey(key: string): { protocol: Protocol; port: number } | null {
  const m = /^(tcp|udp):(\d{1,5})$/.exec(key);
  if (!m) return null;
  const port = parsePort(m[2]);
  if (port === null) return null;
  return { protocol: m[1] as Protocol, port };
}

export function normalizeEndpoint(address: string, port: number): string {
  return `${address}:${port}`;
}

export function parseEndpoint(text: string): { address: string; port: number } | null {
  const m = /^([^:]+):(\d{1,5})$/.exec(text.trim());
  if (!m) return null;
  const port = parsePort(m[2]);
  if (port === null || !isValidIpv4(m[1])) return null;
  return { address: m[1], port };
}

export function clampInt(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.trunc(value)));
}

export function assertMappingLimit(count: number): string | null {
  return count >= MAX_MAPPINGS ? uiText("最多只能建立 {0} 个映射", { 0: MAX_MAPPINGS }) : null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
