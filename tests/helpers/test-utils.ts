import dgram from 'node:dgram';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 8000, label = 'condition', intervalMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs; let lastError: unknown = null;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : ''}`);
}

export function makeTempWorkspace(prefix = 'nathelper-test-'): { root: string; userData: string; scripts: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userData = path.join(root, 'userdata'); const scripts = path.join(root, 'scripts');
  fs.mkdirSync(userData, { recursive: true }); fs.mkdirSync(scripts, { recursive: true });
  return { root, userData, scripts };
}

export async function getFreeUdpPort(): Promise<number> {
  const socket = dgram.createSocket('udp4');
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', () => resolve()); });
  const port = socket.address().port; socket.close(); return port;
}

/** 找一个同时可绑定 TCP 与 UDP 的数值端口（测试 TCP/UDP 同端口路由时使用）。 */
export async function getFreeDualPort(): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = 25000 + Math.floor(Math.random() * 25000);
    const tcp = net.createServer();
    try { await new Promise<void>((resolve, reject) => { tcp.once('error', reject); tcp.listen(port, '0.0.0.0', () => resolve()); }); } catch { try { tcp.close(); } catch { /* ignore */ } continue; }
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    try { await new Promise<void>((resolve, reject) => { const onError = (error: Error) => reject(error); udp.once('error', onError); udp.bind({ port, address: '0.0.0.0', exclusive: true }, () => { udp.off('error', onError); resolve(); }); }); } catch { try { udp.close(); } catch { /* ignore */ } await new Promise<void>((resolve) => tcp.close(() => resolve())); continue; }
    await new Promise<void>((resolve) => udp.close(() => resolve()));
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
    return port;
  }
  throw new Error('无法找到 TCP/UDP 同时空闲的端口');
}

export async function getFreeTcpPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function buildBindingResponse(request: Buffer, mappedPort: number): Buffer | null {
  if (request.length < 20) return null;
  const tid = request.subarray(8, 20);
  const out = Buffer.alloc(32);
  out.writeUInt16BE(0x0101, 0); out.writeUInt16BE(12, 2); out.writeUInt32BE(0x2112a442, 4); tid.copy(out, 8);
  out.writeUInt16BE(0x0020, 20); out.writeUInt16BE(8, 22);
  out[24] = 0; out[25] = 1;
  out.writeUInt16BE((mappedPort ^ 0x2112) & 0xffff, 26);
  const ip = Buffer.from([127, 0, 0, 1]);
  out[28] = ip[0] ^ 0x21; out[29] = ip[1] ^ 0x12; out[30] = ip[2] ^ 0xa4; out[31] = ip[3] ^ 0x42;
  return out;
}

/** 本地 RFC 5389 Binding 服务，UDP/TCP 共用同一端口，映射端口=客户端本地端口。 */
export class LocalStunServer {
  udpQueries = 0; tcpQueries = 0;
  private readonly sockets = new Set<net.Socket>();
  private constructor(public readonly host: string, public readonly port: number, private readonly udp: dgram.Socket, private readonly tcp: net.Server) {}

  static async start(mapPort: (localPort: number) => number = (localPort) => localPort): Promise<LocalStunServer> {
    const tcp = net.createServer();
    await new Promise<void>((resolve, reject) => { tcp.once('error', reject); tcp.listen(0, '127.0.0.1', () => resolve()); });
    const port = (tcp.address() as AddressInfo).port;
    const udp = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) => { udp.once('error', reject); udp.bind(port, '127.0.0.1', () => resolve()); });
    const server = new LocalStunServer('127.0.0.1', port, udp, tcp);
    udp.on('message', (msg, rinfo) => { server.udpQueries++; const reply = buildBindingResponse(msg, mapPort(rinfo.port)); if (reply) udp.send(reply, rinfo.port, rinfo.address); });
    tcp.on('connection', (socket) => {
      server.sockets.add(socket); socket.on('close', () => server.sockets.delete(socket)); socket.on('error', () => undefined);
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (buffered.length < 20) return;
        server.tcpQueries++; const reply = buildBindingResponse(buffered.subarray(0, 20), mapPort(socket.remotePort ?? 0));
        buffered = Buffer.alloc(0); if (reply) socket.write(reply);
      });
    });
    return server;
  }

  get endpoint(): string { return `${this.host}:${this.port}`; }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.tcp.close(() => resolve()));
    await new Promise<void>((resolve) => { try { this.udp.close(() => resolve()); } catch { resolve(); } });
  }
}

export function writeAsciiFile(filePath: string, content: string): void { fs.writeFileSync(filePath, content, 'ascii'); }

/** 本地 HTTP keeper：仅响应 HEAD，连接保持；healthy=false 时立即拒绝/销毁新连接，用于测失败重试。 */
export class LocalKeeperServer {
  requests = 0;
  healthy = true;
  muted = false;
  readonly sockets = new Set<net.Socket>();
  private constructor(public readonly host: string, public readonly port: number, private readonly server: net.Server) {}

  static async start(): Promise<LocalKeeperServer> {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
    const instance = new LocalKeeperServer('127.0.0.1', (server.address() as AddressInfo).port, server);
    server.on('connection', (socket) => instance.accept(socket));
    return instance;
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => { this.sockets.delete(socket); });
    if (!this.healthy) { socket.destroy(); return; }
    let buffered = '';
    socket.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('latin1');
      for (;;) {
        const end = buffered.indexOf('\r\n\r\n');
        if (end < 0) break;
        const header = buffered.slice(0, end); buffered = buffered.slice(end + 4);
        if (header.startsWith('HEAD / ')) { this.requests++; if (!this.muted) socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n'); }
      }
    });
  }

  setHealthy(value: boolean): void {
    this.healthy = value;
    if (!value) for (const socket of [...this.sockets]) socket.destroy();
  }

  async stop(): Promise<void> {
    for (const socket of [...this.sockets]) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}


export class ByteRecorder {
  private readonly parts: Buffer[] = [];
  append(chunk: Buffer): void { this.parts.push(Buffer.from(chunk)); }
  text(): string { return Buffer.concat(this.parts).toString('utf8'); }
  bytes(): number { return this.parts.reduce((sum, p) => sum + p.length, 0); }
}

export function randomTid(): Buffer { return randomBytes(12); }
