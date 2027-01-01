/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import dgram from 'node:dgram';
import net from 'node:net';
import dns from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { isValidIpv4 } from '../shared/validation';

export interface StunEndpoint { address: string; port: number; }

/** STUN 协议级致命错误：无论界面语言如何，都不应再重试同一响应。 */
export class StunFatalError extends Error {}

const MAGIC_COOKIE = 0x2112a442;
const STUN_PROBE_ATTEMPTS = 3;
const STUN_PROBE_ATTEMPT_MS = 1400;
const STUN_STREAM_TIMEOUT_MS = 4000;

export function buildStunRequest(transactionId?: Buffer): { packet: Buffer; transactionId: Buffer } {
  const tid = transactionId ?? randomBytes(12);
  if (tid.length !== 12) throw new StunFatalError(uiText("STUN 事务 ID 必须是 12 字节"));
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(0x0001, 0);
  packet.writeUInt16BE(0, 2);
  packet.writeUInt32BE(MAGIC_COOKIE, 4);
  tid.copy(packet, 8);
  return { packet, transactionId: Buffer.from(tid) };
}

export function parseStunResponse(buf: Buffer, expectedTid?: Buffer): StunEndpoint {
  if (buf.length < 20) throw new StunFatalError(uiText("STUN 响应过短"));
  if (buf.readUInt32BE(4) !== MAGIC_COOKIE) throw new StunFatalError(uiText("STUN Magic Cookie 不匹配"));
  if (expectedTid && !buf.subarray(8, 20).equals(expectedTid)) throw new StunFatalError(uiText("STUN 事务 ID 不匹配"));
  const type = buf.readUInt16BE(0);
  if (type === 0x0111) throw new StunFatalError(uiText("STUN 服务器返回错误响应"));
  if (type !== 0x0101) throw new StunFatalError(uiText("不是 STUN Binding Success 响应"));
  let msgLen = buf.readUInt16BE(2);
  if (msgLen > buf.length - 20) msgLen = buf.length - 20;
  let offset = 20;
  let mapped: StunEndpoint | null = null;
  let foundIpv6 = false;
  let errorCode = 0;
  while (offset + 4 <= 20 + msgLen) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    const v = offset + 4;
    if (v + attrLen > buf.length) break;
    if ((attrType === 0x0020 || attrType === 0x0001) && attrLen >= 8) {
      const family = buf[v + 1];
      if (family === 0x01) {
        let port = buf.readUInt16BE(v + 2);
        const ip = Buffer.from(buf.subarray(v + 4, v + 8));
        if (attrType === 0x0020) {
          port ^= 0x2112;
          ip[0] ^= 0x21; ip[1] ^= 0x12; ip[2] ^= 0xa4; ip[3] ^= 0x42;
          mapped = { address: `${ip[0]}.${ip[1]}.${ip[2]}.${ip[3]}`, port };
          break; // XOR-MAPPED-ADDRESS 优先
        }
        if (!mapped) mapped = { address: `${ip[0]}.${ip[1]}.${ip[2]}.${ip[3]}`, port };
      } else if (family === 0x02 && attrLen >= 20) {
        foundIpv6 = true;
      }
    } else if (attrType === 0x0009 && attrLen >= 4) {
      errorCode = (buf[v + 2] & 0x07) * 100 + buf[v + 3];
    }
    offset += 4 + ((attrLen + 3) & ~3);
  }
  if (!mapped) {
    if (foundIpv6) throw new StunFatalError(uiText("STUN 返回 IPv6 地址，本程序仅支持 IPv4"));
    if (errorCode) throw new StunFatalError(uiText("STUN 错误码 {0}", { 0: errorCode }));
    throw new StunFatalError(uiText("STUN 响应中没有映射地址"));
  }
  if (!isValidIpv4(mapped.address)) throw new StunFatalError(uiText("STUN 返回了无效的 IPv4 地址"));
  return mapped;
}

export async function resolveIpv4(host: string): Promise<string> {
  const trimmed = (host ?? '').trim();
  if (isValidIpv4(trimmed)) return trimmed;
  // 后端服务地址允许 localhost，仍是 IPv4 回环，不经 DNS 查询。
  if (trimmed.toLowerCase() === 'localhost') return '127.0.0.1';
  // 明确拒绝 IPv6 字面量；系统 getaddrinfo 会把 AAAA 混入结果，导致软件工作异常。
  if (trimmed.includes(':')) throw new Error(uiText("不支持 IPv6 地址，仅支持 IPv4 / A 记录: {0}", { 0: trimmed }));
  try {
    // 只走 DNS A 记录查询（dns.resolve4），不使用 dns.lookup，避免拿到 AAAA/IPv6。
    const addresses = await dns.resolve4(trimmed);
    const ipv4 = addresses.find((address) => isValidIpv4(address));
    if (!ipv4) throw new Error(uiText("没有 IPv4 地址"));
    return ipv4;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const detail = code ? uiText("，错误 {0}", { 0: code }) : '';
    throw new Error(uiText("无法解析主机 {0}（仅查询 A 记录{1}）", { 0: trimmed, 1: detail }));
  }
}

/** 查询系统为访问目标地址会选择的本机源地址（TCP/UDP 共用），用于在同一本地端口
 * 同时监听和发起连接；绑定 0.0.0.0 在 Windows 上会与监听 socket 冲突。 */
export async function localAddressForDestination(destinationIp: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let done = false;
    const finish = (address?: string) => {
      if (done) return;
      done = true;
      try { socket.close(); } catch { /* ignore */ }
      resolve(address && isValidIpv4(address) && address !== '0.0.0.0' ? address : '127.0.0.1');
    };
    const timer = setTimeout(() => finish(), 1500);
    socket.once('error', () => { clearTimeout(timer); finish(); });
    socket.connect(port, destinationIp, () => {
      clearTimeout(timer);
      try { finish(socket.address().address); } catch { finish(); }
    });
  });
}

function sendUdp(socket: dgram.Socket, packet: Buffer, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(packet, port, address, (error) => error ? reject(error) : resolve());
  });
}

function waitUdpStunResponse(
  socket: dgram.Socket, transactionId: Buffer, stunIp: string, stunPort: number, timeoutMs: number,
): Promise<StunEndpoint> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onClose = () => { if (settled) return; settled = true; cleanup(); reject(new Error(uiText("UDP socket 已关闭"))); };
    const cleanup = () => { clearTimeout(timer); socket.off('message', onMessage); socket.off('close', onClose); };
    const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      if (rinfo.address !== stunIp || rinfo.port !== stunPort) return;
      try {
        const endpoint = parseStunResponse(msg, transactionId);
        if (settled) return;
        settled = true; cleanup(); resolve(endpoint);
      } catch (error) {
        if (settled) return;
        settled = true; cleanup();
        reject(error);
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true; cleanup(); reject(new Error(uiText("STUN 请求超时")));
    }, timeoutMs);
    socket.on('message', onMessage); socket.on('close', onClose);
  });
}

/** 在已绑定的 UDP socket 上发一次 Binding Request（映射自己的保活路径用）。 */
export async function queryUdpStunOnSocket(
  socket: dgram.Socket, stunIp: string, stunPort: number, timeoutMs = STUN_PROBE_ATTEMPT_MS,
): Promise<StunEndpoint> {
  const { packet, transactionId } = buildStunRequest();
  const waiting = waitUdpStunResponse(socket, transactionId, stunIp, stunPort, timeoutMs);
  try {
    await sendUdp(socket, packet, stunPort, stunIp);
    return await waiting;
  } catch (error) {
    // waiting 超时/解析失败都会被这里接住；避免未处理拒绝。
    await waiting.catch(() => undefined);
    throw error;
  }
}

/** 绑定指定本地端口，用临时 UDP socket 向 STUN 查询外部端点（外部端口检查）。 */
export async function probeUdpPort(localPort: number, stunHost: string, stunPort: number): Promise<StunEndpoint> {
  const stunIp = await resolveIpv4(stunHost);
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(new Error(uiText("绑定本地端口 {0} 失败: {1}", { 0: localPort, 1: error.message })));
      socket.once('error', onError);
      socket.bind({ port: localPort, address: '0.0.0.0', exclusive: true }, () => {
        socket.off('error', onError); resolve();
      });
    });
  } catch (error) { try { socket.close(); } catch { /* ignore */ } throw error; }
  let lastError: unknown = null;
  try {
    for (let attempt = 0; attempt < STUN_PROBE_ATTEMPTS; attempt++) {
      const { packet, transactionId } = buildStunRequest();
      const waiting = waitUdpStunResponse(socket, transactionId, stunIp, stunPort, STUN_PROBE_ATTEMPT_MS);
      try {
        await sendUdp(socket, packet, stunPort, stunIp);
        return await waiting;
      } catch (error) {
        await waiting.catch(() => undefined);
        lastError = error;
        if (error instanceof StunFatalError) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(uiText("STUN 服务器 {0} 次尝试均无响应", { 0: STUN_PROBE_ATTEMPTS }));
  } finally { try { socket.close(); } catch { /* ignore */ } }
}

export interface TcpStunOptions {
  localPort: number;
  localAddress?: string;
  timeoutMs?: number;
}

/** 从指定本地端口发起临时 TCP 连接到 STUN，读取一个 Binding Success 响应。 */
export async function probeTcpPort(stunHost: string, stunPort: number, options: TcpStunOptions): Promise<StunEndpoint> {
  const stunIp = await resolveIpv4(stunHost);
  const localAddress = options.localAddress ?? await localAddressForDestination(stunIp, stunPort);
  const timeoutMs = options.timeoutMs ?? STUN_STREAM_TIMEOUT_MS;
  const { packet, transactionId } = buildStunRequest();
  return new Promise((resolve, reject) => {
    let settled = false; let received = Buffer.alloc(0);
    const socket = net.createConnection({
      host: stunIp, port: stunPort, family: 4, localPort: options.localPort, localAddress,
    });
    const finish = (error: Error | null, endpoint?: StunEndpoint) => {
      if (settled) return; settled = true; clearTimeout(timer);
      socket.removeAllListeners('data'); socket.removeAllListeners('error'); socket.removeAllListeners('connect');
      // 这是临时 STUN 查询连接，不是持有 NAT 映射的 keeper。用 RST 收尾可以避免
      // 本地端口（127.0.0.1:port）进入 TIME_WAIT，否则下一次同端口探测会 EADDRINUSE。
      try { if (!socket.destroyed) socket.resetAndDestroy(); else socket.destroy(); } catch { socket.destroy(); }
      if (error) reject(error); else resolve(endpoint!);
    };
    const timer = setTimeout(() => finish(new Error(uiText("TCP STUN 查询超时"))), timeoutMs);
    socket.once('error', (error) => finish(new Error(uiText("TCP STUN 查询失败: {0}", { 0: error.message }))));
    socket.once('connect', () => { socket.write(packet); });
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 20) return;
      const msgLen = received.readUInt16BE(2);
      if (msgLen > 4096) { finish(new Error(uiText("STUN TCP 响应长度异常"))); return; }
      if (received.length < 20 + msgLen) return;
      try { finish(null, parseStunResponse(received.subarray(0, 20 + msgLen), transactionId)); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
    socket.once('close', () => { if (!settled) finish(new Error(uiText("STUN TCP 连接已关闭"))); });
  });
}
