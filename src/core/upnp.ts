/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import dgram from 'node:dgram';
import { execFile } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import type { Protocol } from '../shared/types';
import { isPublicIpv4, isValidIpv4 } from '../shared/validation';
import { decodeXmlEntities, escapeXml, findXmlElements, findXmlText } from './xml';
import { localAddressForDestination, resolveIpv4 } from './stun';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const GATEWAY_CACHE_MS = 5 * 60 * 1000;
const GATEWAY_FAIL_CACHE_MS = 60 * 1000;
const HTTP_TIMEOUT_MS = 5000;

export interface UpnpGateway {
  friendlyName: string;
  serviceType: string;
  controlUrl: string;
  descriptionUrl: string;
}

export interface UpnpMappingResult {
  externalIp: string;
  externalPort: number;
  gateway: UpnpGateway;
}

function upnpAbortError(): Error {
  const error = new Error(uiText("UPnP 操作已取消"));
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw upnpAbortError();
}

/** 让等待共享 Promise 的调用方可以被自己的 signal 立即取消（底层共享任务继续收尾）。 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(upnpAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(upnpAbortError()); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function httpRequest(urlString: string, options: { method?: string; headers?: Record<string, string>; body?: Buffer; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try { url = new URL(urlString); } catch { reject(new Error(uiText("UPnP URL 无效: {0}", { 0: urlString }))); return; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') { reject(new Error(uiText("UPnP 只支持 HTTP(S)"))); return; }
    if (options.signal?.aborted) { reject(upnpAbortError()); return; }
    const lib = url.protocol === 'https:' ? https : http;
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
    if (options.body) headers['Content-Length'] = options.body.length;
    const req = lib.request(url, { method: options.method ?? 'GET', headers, timeout: options.timeoutMs ?? HTTP_TIMEOUT_MS, signal: options.signal }, (res) => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 1024 * 1024) { res.destroy(new Error(uiText("UPnP 响应过大"))); return; } chunks.push(chunk); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(uiText("UPnP HTTP 请求超时"))));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** 从 serviceType 中识别 WAN*Connection 服务，容忍命名空间、版本缺失、大小写与多余空白。
 * 优先级：WANIPConnection > WANPPPConnection，同类中高版本优先。 */
function wanConnectionPriority(serviceType: string): number {
  const normalized = serviceType.replace(/\s+/g, ' ').trim().toLowerCase();
  const ip = /\bwanipconnection\b/.test(normalized);
  const ppp = /\bwanpppconnection\b/.test(normalized);
  if (!ip && !ppp) return -1;
  const versionMatch = /(?:wan(?:ip|ppp)connection)[^\d]*(\d+)(?:\.(\d+))?/.exec(normalized);
  const major = versionMatch ? Number(versionMatch[1]) : 0;
  const minor = versionMatch && versionMatch[2] ? Number(versionMatch[2]) : 0;
  const versionBonus = major >= 2 ? 0 : major === 1 ? 1 : 2;
  // 0..2: WANIPConnection (v2, v1, 其他/无版本); 3..5: WANPPPConnection
  return (ip ? 0 : 3) + versionBonus - (minor > 0 ? 0.1 : 0);
}

/** 解析 IGD 设备描述，优先选 WANIPConnection，其次 WANPPPConnection。
 * 兼容 immortalWrt / OpenWrt miniupnpd 等各种合法 serviceType 与命名空间写法。 */
export function parseIgdDescription(xml: string, descriptionUrl: string): UpnpGateway {
  const friendlyName = findXmlText(xml, 'friendlyName') ?? 'UPnP IGD';
  const urlBase = findXmlText(xml, 'URLBase');
  let base: URL;
  try { base = new URL(urlBase || descriptionUrl); } catch { throw new Error(uiText("UPnP 设备描述 URL 无效")); }
  const services = findXmlElements(xml, 'service');
  const candidates: { serviceType: string; controlUrl: string; priority: number }[] = [];
  for (const block of services) {
    const serviceType = findXmlText(block, 'serviceType') ?? '';
    const controlUrl = findXmlText(block, 'controlURL') ?? '';
    if (!controlUrl) continue;
    const priority = wanConnectionPriority(serviceType);
    if (priority >= 0) candidates.push({ serviceType, controlUrl, priority });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const chosen = candidates[0];
  if (!chosen) throw new Error(uiText("网关描述中没有 WANIPConnection / WANPPPConnection 服务"));
  let controlUrl: string;
  try { controlUrl = new URL(chosen.controlUrl, base).toString(); } catch { throw new Error(uiText("网关 controlURL 无效")); }
  return { friendlyName, serviceType: chosen.serviceType, controlUrl, descriptionUrl };
}

function ssdpLocation(response: string): string | null {
  for (const line of response.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    if (line.slice(0, idx).trim().toUpperCase() === 'LOCATION') {
      const value = line.slice(idx + 1).trim();
      if (/^http:\/\//i.test(value)) return value;
    }
  }
  return null;
}

async function defaultGatewayIPv4(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const routeExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'route.exe');
  return await new Promise((resolve) => {
    execFile(routeExe, ['print', '-4', '0.0.0.0'], { windowsHide: true, timeout: 2500, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) { resolve(null); return; }
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d{1,3}(?:\.\d{1,3}){3})\s+/.exec(line);
        if (m && isValidIpv4(m[1]) && m[1] !== '0.0.0.0' && m[1] !== '127.0.0.1') { resolve(m[1]); return; }
      }
      resolve(null);
    });
  });
}

/** 收集窗口内所有 SSDP 响应的 LOCATION（去重），供逐一读取设备描述时挑选真正的网关。 */
export async function discoverSsdpLocations(timeoutMs = 1500): Promise<string[]> {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    socket.once('error', onError);
    socket.bind(0, () => { socket.off('error', onError); resolve(); });
  }).catch((error) => { try { socket.close(); } catch { /* ignore */ } throw error; });
  // 多网卡（VPN / Hyper-V / WSL）时系统默认组播出口可能不是能到公网的那张网卡。
  // 与旧 Win32 实现一致：按默认路由选择本机出口地址，把它设为 IP_MULTICAST_IF。
  try {
    const localAddress = await localAddressForDestination('8.8.8.8', 53);
    if (localAddress && localAddress !== '127.0.0.1') { socket.setMulticastInterface(localAddress); socket.setMulticastTTL(2); }
  } catch { /* 没有默认路由时仍尝试系统默认组播出口 */ }
  const gateway = await defaultGatewayIPv4();
  const targets = [
    'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
    'urn:schemas-upnp-org:device:WANDevice:1',
    'upnp:rootdevice',
  ];
  return await new Promise<string[]>((resolve, reject) => {
    let settled = false; let sent = 0; let received = 0; let sentUnicast = false;
    const locations = new Set<string>();
    let timer: NodeJS.Timeout | null = null; let retryTimer: NodeJS.Timeout | null = null;
    const finish = (error: Error | null) => {
      if (settled) return; settled = true;
      if (timer) clearTimeout(timer); if (retryTimer) clearTimeout(retryTimer);
      socket.removeAllListeners('message');
      try { socket.close(); } catch { /* ignore */ }
      if (error) reject(error); else resolve([...locations]);
    };
    const sendRequests = (destination = SSDP_ADDRESS) => {
      const hostHeader = destination === SSDP_ADDRESS ? `${SSDP_ADDRESS}:${SSDP_PORT}` : destination;
      for (const target of targets) {
        const request = Buffer.from([
          'M-SEARCH * HTTP/1.1', `HOST: ${hostHeader}`, 'MAN: "ssdp:discover"', 'MX: 2', `ST: ${target}`, '', ''
        ].join('\r\n'));
        for (let i = 0; i < 3; i++) {
          try { socket.send(request, SSDP_PORT, destination, () => undefined); sent++; } catch { /* count send failure */ }
        }
      }
    };
    socket.on('message', (msg: Buffer) => {
      received++; const location = ssdpLocation(msg.toString('utf8'));
      if (location) locations.add(location);
    });
    const armTimeout = (ms: number) => {
      timer = setTimeout(() => {
        // 少数旧固件只回应发往网关本身的单播 M-SEARCH：组播没结果时再单播试一轮。
        if (!sentUnicast && gateway) {
          sentUnicast = true; sendRequests(gateway);
          retryTimer = setTimeout(() => { if (!settled) sendRequests(gateway); }, 150);
          armTimeout(1000); return;
        }
        finish(new Error(sent === 0 ? uiText("SSDP 请求发送失败") : uiText("SSDP 未发现 UPnP 网关（发送 {0} 次，收到 {1} 个响应）", { 0: sent, 1: received })));
      }, ms);
    };
    armTimeout(timeoutMs);
    retryTimer = setTimeout(() => { if (!settled) sendRequests(); }, Math.min(150, Math.max(10, timeoutMs - 50)));
    sendRequests();
  });
}

/** 兼容旧调用方：返回第一个 SSDP LOCATION。 */
export async function discoverSsdpLocation(timeoutMs = 1500): Promise<string> {
  const locations = await discoverSsdpLocations(timeoutMs);
  const first = locations[0];
  if (!first) throw new Error(uiText("SSDP 未发现 UPnP 网关（发送 {0} 次，收到 {1} 个响应）", { 0: 0, 1: 0 }));
  return first;
}

export interface UpnpManagerOptions {
  localAddressProvider?: (destinationIp: string, port: number) => Promise<string>;
  discoverLocation?: () => Promise<string>;
  discoverLocations?: () => Promise<string[]>;
  now?: () => number;
  discoverTimeoutMs?: number;
  gatewayCacheMs?: number;
  failureCacheMs?: number;
}

export class UpnpManager {
  private gateway: UpnpGateway | null = null;
  private gatewayAt = 0;
  private lastFailure: string | null = null;
  private lastFailureAt = 0;
  private gatewayPromise: Promise<UpnpGateway> | null = null;
  private readonly now: () => number;
  private readonly localAddress: (destinationIp: string, port: number) => Promise<string>;
  private readonly discoverTimeoutMs: number;
  private readonly discoverLocation: () => Promise<string>;
  private readonly discoverLocations: () => Promise<string[]>;
  private readonly gatewayCacheMs: number;
  private readonly failureCacheMs: number;

  constructor(options: UpnpManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.localAddress = options.localAddressProvider ?? localAddressForDestination;
    this.discoverTimeoutMs = options.discoverTimeoutMs ?? 3200;
    this.discoverLocation = options.discoverLocation ?? (() => discoverSsdpLocation(this.discoverTimeoutMs));
    this.discoverLocations = options.discoverLocations ?? (options.discoverLocation
      ? async () => [await this.discoverLocation()]
      : () => discoverSsdpLocations(this.discoverTimeoutMs));
    this.gatewayCacheMs = options.gatewayCacheMs ?? GATEWAY_CACHE_MS;
    this.failureCacheMs = options.failureCacheMs ?? GATEWAY_FAIL_CACHE_MS;
  }

  invalidateGateway(): void { this.gateway = null; this.gatewayAt = 0; this.lastFailure = null; }

  async ensureGateway(signal?: AbortSignal): Promise<UpnpGateway> {
    throwIfAborted(signal);
    const now = this.now();
    if (this.gateway && now - this.gatewayAt < this.gatewayCacheMs) return this.gateway;
    if (this.lastFailure && now - this.lastFailureAt < this.failureCacheMs) throw new Error(this.lastFailure);
    // 单飞合并：多个映射首次启动时共享同一个发现 + 描述请求，不重复 SSDP / route.exe / HTTP。
    if (this.gatewayPromise) return raceAbort(this.gatewayPromise, signal);
    const pending = (async () => {
      try {
        const locations = await this.discoverLocations();
        let lastError: Error | null = null;
        // 多设备环境（路由器 + 其他 UPnP 设备）逐一尝试，优先选含 WAN*Connection 的 IGD。
        for (const location of locations) {
          try {
            const response = await httpRequest(location, { timeoutMs: HTTP_TIMEOUT_MS });
            if (response.status < 200 || response.status >= 300) throw new Error(uiText("获取设备描述失败（HTTP {0}）", { 0: response.status }));
            const gateway = parseIgdDescription(response.text, location);
            this.gateway = gateway; this.gatewayAt = this.now(); this.lastFailure = null; this.lastFailureAt = 0;
            return gateway;
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));
          }
        }
        throw lastError ?? new Error(uiText("SSDP 未发现 UPnP 网关（发送 {0} 次，收到 {1} 个响应）", { 0: 0, 1: 0 }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.lastFailure = message; this.lastFailureAt = this.now();
        throw new Error(message);
      }
    })();
    this.gatewayPromise = pending;
    try { return await raceAbort(pending, signal); } finally { if (this.gatewayPromise === pending) this.gatewayPromise = null; }
  }

  private async soap(gateway: UpnpGateway, action: string, args: [string, string][], signal?: AbortSignal): Promise<string> {
    const body = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>',
      `<u:${action} xmlns:u="${gateway.serviceType}">`,
      ...args.map(([name, value]) => `<${name}>${escapeXml(value)}</${name}>`),
      `</u:${action}></s:Body></s:Envelope>`,
    ].join('');
    const response = await httpRequest(gateway.controlUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${gateway.serviceType}#${action}"` },
      body: Buffer.from(body, 'utf8'),
      signal,
    });
    if (response.status < 200 || response.status >= 300) {
      const code = findXmlText(response.text, 'errorCode');
      const description = findXmlText(response.text, 'errorDescription');
      const detail = [code ? uiText("UPnP 错误 {0}", { 0: code }) : '', description ?? '', `HTTP ${response.status}`].filter(Boolean).join(' · ');
      throw new Error(uiText("{0} 失败: {1}", { 0: action, 1: detail }));
    }
    return response.text;
  }

  async mapPort(protocol: Protocol, internalPort: number, signal?: AbortSignal): Promise<UpnpMappingResult> {
    throwIfAborted(signal);
    const gateway = await this.ensureGateway(signal);
    throwIfAborted(signal);
    const ipReply = await this.soap(gateway, 'GetExternalIPAddress', [], signal);
    const externalIp = findXmlText(ipReply, 'NewExternalIPAddress');
    if (!externalIp) throw new Error(uiText("UPnP 网关未返回外部 IP"));
    let host = '';
    try { host = new URL(gateway.controlUrl).hostname; } catch { /* fallback below */ }
    let destinationIp = '8.8.8.8';
    try { if (host) destinationIp = await resolveIpv4(host); } catch { /* keep default */ }
    throwIfAborted(signal);
    const internalClient = await this.localAddress(destinationIp, 80);
    throwIfAborted(signal);
    const proto = protocol === 'tcp' ? 'TCP' : 'UDP';
    await this.soap(gateway, 'AddPortMapping', [
      ['NewRemoteHost', ''], ['NewExternalPort', String(internalPort)], ['NewProtocol', proto],
      ['NewInternalPort', String(internalPort)], ['NewInternalClient', internalClient],
      ['NewEnabled', '1'], ['NewPortMappingDescription', 'NAThelper'], ['NewLeaseDuration', '3600'],
    ], signal);
    throwIfAborted(signal);
    let verified = false;
    try {
      const reply = await this.soap(gateway, 'GetSpecificPortMappingEntry', [
        ['NewRemoteHost', ''], ['NewExternalPort', String(internalPort)], ['NewProtocol', proto],
      ], signal);
      const mappedClient = findXmlText(reply, 'NewInternalClient');
      const mappedPort = findXmlText(reply, 'NewInternalPort');
      const enabled = findXmlText(reply, 'NewEnabled');
      verified = mappedClient === internalClient && mappedPort === String(internalPort) && (enabled === '1' || enabled === 'true');
    } catch (error) {
      if (signal?.aborted) throw upnpAbortError();
      verified = false;
    }
    if (!verified) {
      await this.deletePort(protocol, internalPort).catch(() => undefined);
      throw new Error(uiText("UPnP AddPortMapping 后回读校验失败"));
    }
    return { externalIp, externalPort: internalPort, gateway };
  }

  async deletePort(protocol: Protocol, externalPort: number, signal?: AbortSignal): Promise<void> {
    const gateway = await this.ensureGateway(signal);
    await this.soap(gateway, 'DeletePortMapping', [
      ['NewRemoteHost', ''], ['NewExternalPort', String(externalPort)], ['NewProtocol', protocol === 'tcp' ? 'TCP' : 'UDP'],
    ], signal);
  }
}

export { isPublicIpv4 };
export { decodeXmlEntities };
