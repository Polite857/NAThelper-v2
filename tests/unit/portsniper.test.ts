import dgram from 'node:dgram';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../../src/core/engine';
import type { UpnpManager } from '../../src/core/upnp';
import { SettingsStore } from '../../src/core/settings-store';
import { PortSniperSession, SNIPER_WINDOW_SIZE, type PortSniperProgress, type PortSniperTuning } from '../../src/core/portsniper';
import { LocalKeeperServer, getFreeUdpPort, makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } } });

const WINDOW = 45056; // 4096 对齐的测试窗口
const TARGET = WINDOW + 3;

function bindingResponse(request: Buffer, mappedPort: number): Buffer | null {
  if (request.length < 20) return null;
  const tid = request.subarray(8, 20);
  const out = Buffer.alloc(32);
  out.writeUInt16BE(0x0101, 0); out.writeUInt16BE(12, 2); out.writeUInt32BE(0x2112a442, 4); tid.copy(out, 8);
  out.writeUInt16BE(0x0020, 20); out.writeUInt16BE(8, 22); out[24] = 0; out[25] = 1;
  out.writeUInt16BE((mappedPort ^ 0x2112) & 0xffff, 26);
  const ip = Buffer.from([127, 0, 0, 1]); out[28] = ip[0] ^ 0x21; out[29] = ip[1] ^ 0x12; out[30] = ip[2] ^ 0xa4; out[31] = ip[3] ^ 0x42;
  return out;
}

/** 测试用 CGNAT 分配器：外部端口 = WINDOW + (本地端口 - base) % 4096。 */
class WindowStunServer {
  udpQueries = 0; tcpQueries = 0;
  private readonly sockets = new Set<net.Socket>();
  private constructor(public readonly host: string, public readonly port: number, private readonly udp: dgram.Socket, private readonly tcp: net.Server) {}
  static async start(base: number, allToTarget = false): Promise<WindowStunServer> {
    const tcp = net.createServer();
    await new Promise<void>((resolve, reject) => { tcp.once('error', reject); tcp.listen(0, '127.0.0.1', () => resolve()); });
    const port = (tcp.address() as AddressInfo).port;
    const udp = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) => { udp.once('error', reject); udp.bind(port, '127.0.0.1', () => resolve()); });
    const server = new WindowStunServer('127.0.0.1', port, udp, tcp);
    const map = (localPort: number) => allToTarget ? TARGET : WINDOW + ((localPort - base) % SNIPER_WINDOW_SIZE);
    udp.on('message', (msg, rinfo) => { server.udpQueries++; const reply = bindingResponse(msg, map(rinfo.port)); if (reply) udp.send(reply, rinfo.port, rinfo.address); });
    tcp.on('connection', (socket) => {
      server.sockets.add(socket); socket.on('close', () => server.sockets.delete(socket)); socket.on('error', () => undefined);
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 20) {
          const len = buffered.readUInt16BE(2);
          if (buffered.length < 20 + len) break;
          server.tcpQueries++; const reply = bindingResponse(buffered.subarray(0, 20), map(socket.remotePort ?? 0));
          buffered = buffered.subarray(20 + len); if (reply) socket.write(reply);
        }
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

async function freeUdpBlock(size: number): Promise<number> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const base = 12000 + Math.floor(Math.random() * 20000);
    const sockets: dgram.Socket[] = []; let ok = true;
    for (let i = 0; i < size; i++) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      try { await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.bind({ port: base + i, address: '0.0.0.0', exclusive: true }, () => resolve()); }); sockets.push(socket); }
      catch { ok = false; try { socket.close(); } catch { /* ignore */ } break; }
    }
    await Promise.all(sockets.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))));
    if (ok) return base;
  }
  throw new Error('找不到可用的 UDP 测试端口块');
}

async function freeTcpBlock(size: number): Promise<number> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const base = 12000 + Math.floor(Math.random() * 20000);
    const servers: net.Server[] = []; let ok = true;
    for (let i = 0; i < size; i++) {
      const server = net.createServer();
      try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(base + i, '0.0.0.0', () => resolve()); }); servers.push(server); }
      catch { ok = false; try { server.close(); } catch { /* ignore */ } break; }
    }
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    if (ok) return base;
  }
  throw new Error('找不到可用的 TCP 测试端口块');
}

function tuning(base: number): Partial<PortSniperTuning> {
  return { localPortStart: base, localPortEnd: base + 15, batchSize: 4, probeTimeoutMs: 200, tcpTimeoutMs: 200, probeRetries: 1,
    retryIntervalMs: 10, windowCheckMs: 5, roundAttempts: 100, udpCooldownMs: 5000, tcpCooldownMs: 5000, randomizeLocalStart: true };
}

function sniperInput(protocol: 'udp' | 'tcp', backendPort: number, stun: string, extra: Record<string, unknown> = {}) {
  return { protocol, localPort: '', backendHost: '127.0.0.1', backendPort: String(backendPort), name: `${protocol}-sniper-test`, stun,
    useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false, usePortSniper: true, sniperExternalPort: String(TARGET), ...extra };
}

function makeSniperEngine(ws: { userData: string; scripts: string }, stunText: string, sniper: Partial<PortSniperTuning>, keeper?: { host: string; port: number }, overrides: { tcpKeepaliveMs?: number; udpKeepaliveMs?: number; retryMs?: number; tickMs?: number } = {}): Engine {
  const store = new SettingsStore(path.join(ws.userData, 'settings.json'));
  store.patchUiFields({ lastStun: stunText });
  const engine = new Engine({ store, baseDir: ws.scripts, upnp: null, keeper: { enabled: Boolean(keeper), ...(keeper ?? {}) },
    notify: { recheckMs: 3_600_000, fileLog: false }, tickMs: overrides.tickMs ?? 20, udpKeepaliveMs: overrides.udpKeepaliveMs ?? 60_000, tcpKeepaliveMs: overrides.tcpKeepaliveMs ?? 60_000, retryMs: overrides.retryMs ?? 100,
    btSweepMs: 60, udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000, sniper,
  });
  cleanup.push(async () => { await engine.shutdown(); });
  return engine;
}

function bindTcp(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(port, '0.0.0.0', () => resolve(server)); });
}
function bindUdpExclusive(port: number): Promise<dgram.Socket> {
  return new Promise((resolve, reject) => { const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false }); socket.once('error', reject); socket.bind({ port, address: '0.0.0.0', exclusive: true }, () => resolve(socket)); });
}
async function canBindUdp(port: number): Promise<boolean> { try { const s = await bindUdpExclusive(port); await new Promise<void>((resolve) => s.close(() => resolve())); return true; } catch { return false; } }
async function canBindTcp(port: number): Promise<boolean> { try { const s = await bindTcp(port); await new Promise<void>((resolve) => s.close(() => resolve())); return true; } catch { return false; } }

async function udpRoundTrip(port: number, payload: string, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4'); const timer = setTimeout(() => { socket.close(); reject(new Error('UDP round trip timeout')); }, timeoutMs);
    socket.once('error', (error) => { clearTimeout(timer); try { socket.close(); } catch { /* ignore */ } reject(error); });
    socket.on('message', (msg) => { clearTimeout(timer); socket.close(); resolve(msg.toString('utf8')); });
    socket.send(payload, port, '127.0.0.1');
  });
}
function tcpRoundTrip(port: number, payload: string, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }); let data = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('TCP round trip timeout')); }, timeoutMs);
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    socket.on('data', (chunk: Buffer) => { data += chunk.toString('utf8'); if (data.includes('echo:')) { clearTimeout(timer); socket.destroy(); resolve(data); } });
    socket.once('connect', () => socket.write(payload));
  });
}

describe('PortSniper TypeScript 模块：窗口探测、异步会话与停止取消', () => {
  it('会话从当前窗口并发打洞到目标外部端口并交还持有映射的 UDP socket；停止后无新探针', async () => {
    const base = await freeUdpBlock(16); const server = await WindowStunServer.start(base); cleanup.push(() => server.close());
    const progress: PortSniperProgress[] = [];
    const session = new PortSniperSession({ protocol: 'udp', targetExternalPort: TARGET, stunHost: server.host, stunPort: server.port, tuning: tuning(base),
      log: () => undefined, onProgress: (p) => progress.push(p) });
    const hit = await session.run();
    expect(hit).not.toBeNull(); expect(hit!.protocol).toBe('udp'); expect(hit!.localPort).toBe(base + 3); expect(hit!.endpoint.port).toBe(TARGET);
    expect(hit!.udpSocket).not.toBeNull(); expect(hit!.udpSocket!.address().port).toBe(base + 3);
    expect(progress.some((p) => p.windowStart === WINDOW && p.phase === 'locked')).toBe(true);
    await new Promise<void>((resolve) => hit!.udpSocket!.close(() => resolve()));

    const outsideBase = await freeUdpBlock(4);
    const outsideProgress: PortSniperProgress[] = [];
    const waiting = new PortSniperSession({ protocol: 'udp', targetExternalPort: WINDOW + SNIPER_WINDOW_SIZE + 3, stunHost: server.host, stunPort: server.port,
      tuning: tuning(outsideBase), log: () => undefined, onProgress: (p) => outsideProgress.push(p) });
    const pending = waiting.run();
    await waitFor(() => outsideProgress.some((p) => p.phase === 'waiting-window'), 3000, 'waiting-window state');
    expect(outsideProgress.find((p) => p.phase === 'waiting-window')!.message).toContain('不在当前');
    waiting.stop(); await expect(pending).resolves.toBeNull();
    await sleep(80); // 让 stop() 前已发出的单个 UDP 包到达并计数完
    const queriesAfterStop = server.udpQueries; await sleep(150);
    expect(server.udpQueries).toBe(queriesAfterStop); // 定时/探针都已取消，没有后台任务继续打 STUN
  });
});

describe('NAThelper 与 PortSniper 集成：UDP', () => {
  it('勾选后自动探测窗口→打洞→接管转发→停止/删除清理并释放端口；配置保存', async () => {
    const base = await freeUdpBlock(16); const server = await WindowStunServer.start(base); cleanup.push(() => server.close());
    const ws = makeTempWorkspace('nathelper-sniper-udp-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const backend = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.bind(0, '127.0.0.1', () => resolve()); });
    backend.on('message', (msg, rinfo) => backend.send(Buffer.concat([Buffer.from('echo:'), msg]), rinfo.port, rinfo.address));
    cleanup.push(() => new Promise<void>((resolve) => { try { backend.close(() => resolve()); } catch { resolve(); } }));
    const backendPort = backend.address().port;
    const engine = makeSniperEngine(ws, server.endpoint, tuning(base));
    const add = engine.addMapping(sniperInput('udp', backendPort, server.endpoint));
    expect(add.ok).toBe(true); const id = add.value!;
    expect(engine.mappingViews()[0]).toMatchObject({ usePortSniper: true, sniperExternalPort: TARGET, localPort: 0, useUpnp: false });
    await waitFor(() => { const m = engine.mappingViews()[0]; return m?.mappingReady && m.statusKind === 'running' && m.localPort === base + 3; }, 6000, 'sniper UDP mapping ready');
    const m = engine.mappingViews()[0];
    expect(m.publicAddress).toBe(`127.0.0.1:${TARGET}`); expect(m.sniperState).toBe('locked'); expect(m.sniperAttempts).toBeGreaterThan(0);
    expect(m.status).toBe('运行中 · PortSniper');
    const probe = await engine.probePortSniperWindow('udp');
    expect(probe.ok).toBe(true); expect(probe.value).toMatchObject({ protocol: 'udp', windowStart: WINDOW, windowEnd: WINDOW + 4095, blockStart: WINDOW, blockEnd: WINDOW + 63, publicIp: '127.0.0.1' });
    expect(probe.value!.localPort).not.toBe(base + 3); // 避开正在使用的映射本地端口

    const beforeQueries = server.udpQueries;
    expect(await udpRoundTrip(base + 3, 'hello-sniper')).toBe('echo:hello-sniper');
    expect(server.udpQueries).toBeGreaterThanOrEqual(beforeQueries);

    expect((await engine.stopMapping(id)).ok).toBe(true);
    expect(engine.mappingViews()[0].statusKind).toBe('idle');
    await waitFor(() => canBindUdp(base + 3), 2000, 'UDP local port free after stop');
    await sleep(80); const afterStopQueries = server.udpQueries; await sleep(160);
    expect(server.udpQueries).toBe(afterStopQueries);

    expect((await engine.startMapping(id)).ok).toBe(true);
    await waitFor(() => engine.mappingViews()[0]?.mappingReady && engine.mappingViews()[0]?.statusKind === 'running', 6000, 'UDP sniper mapping restarted');
    expect(await udpRoundTrip(base + 3, 'again')).toBe('echo:again');
    expect((await engine.deleteMapping(id)).ok).toBe(true);
    await waitFor(() => engine.mappingViews().length === 0, 1000, 'mapping deleted');
    await waitFor(() => canBindUdp(base + 3), 2000, 'UDP local port free after delete');
    const persisted = new SettingsStore(path.join(ws.userData, 'settings.json')).get();
    expect(persisted.lastUsePortSniper).toBe(true); expect(persisted.lastSniperExternalPort).toBe(String(TARGET));
  });
});

describe('NAThelper 与 PortSniper 集成：TCP', () => {
  it('TCP 命中后同端口监听、FIN 交接 HTTP keeper、可转发；停止清理 listener/keeper 并释放本地端口', async () => {
    const base = await freeTcpBlock(16); const server = await WindowStunServer.start(base); cleanup.push(() => server.close());
    const keeper = await LocalKeeperServer.start(); cleanup.push(() => keeper.stop());
    const ws = makeTempWorkspace('nathelper-sniper-tcp-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const backend = net.createServer((socket) => { socket.on('error', () => undefined); socket.on('data', (chunk: Buffer) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))); });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => { backend.close(() => resolve()); }));
    const backendPort = (backend.address() as AddressInfo).port;
    const engine = makeSniperEngine(ws, server.endpoint, tuning(base), { host: keeper.host, port: keeper.port });
    const add = engine.addMapping(sniperInput('tcp', backendPort, server.endpoint));
    expect(add.ok).toBe(true); const id = add.value!;
    await waitFor(() => { const m = engine.mappingViews()[0]; return m?.mappingReady && m.statusKind === 'running' && m.localPort === base + 3; }, 8000, 'sniper TCP mapping ready');
    const m = engine.mappingViews()[0];
    expect(m.publicAddress).toBe(`127.0.0.1:${TARGET}`); expect(m.localPort).toBe(base + 3); expect(m.sniperState).toBe('locked');
    expect(m.status).toBe('运行中 · PortSniper'); expect(server.tcpQueries).toBeGreaterThan(0);
    await waitFor(() => keeper.requests >= 1, 2000, 'HTTP keeper HEAD received');
    expect(await tcpRoundTrip(base + 3, 'hello-tcp')).toBe('echo:hello-tcp');

    expect((await engine.stopMapping(id)).ok).toBe(true);
    expect(engine.mappingViews()[0].statusKind).toBe('idle');
    await waitFor(() => canBindTcp(base + 3), 2500, 'TCP local port free after stop');
    await waitFor(() => keeper.sockets.size === 0, 2000, 'keeper connection closed');
    await sleep(60); const afterStop = server.tcpQueries; await sleep(160); expect(server.tcpQueries).toBe(afterStop);

    expect((await engine.deleteMapping(id)).ok).toBe(true);
    await waitFor(() => engine.mappingViews().length === 0, 1000, 'mapping deleted');
    await waitFor(() => canBindTcp(base + 3), 2000, 'TCP local port free after delete');
  });
});

describe('PortSniper 保活丢失后的自动恢复', () => {
  it('TCP HTTP keeper 连续失败后自动关闭旧 listener/keeper、重新狙击并恢复转发', async () => {
    const base = await freeTcpBlock(16); const server = await WindowStunServer.start(base, true); cleanup.push(() => server.close()); // 恢复测试：范围内任意本地端口都命中目标
    const keeper = await LocalKeeperServer.start(); cleanup.push(() => keeper.stop());
    const ws = makeTempWorkspace('nathelper-sniper-tcp-recover-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const backend = net.createServer((socket) => { socket.on('error', () => undefined); socket.on('data', (chunk: Buffer) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))); });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => { backend.close(() => resolve()); }));
    const backendPort = (backend.address() as AddressInfo).port;
    const engine = makeSniperEngine(ws, server.endpoint, tuning(base), { host: keeper.host, port: keeper.port }, { tcpKeepaliveMs: 40, retryMs: 20, tickMs: 10 });
    const add = engine.addMapping(sniperInput('tcp', backendPort, server.endpoint)); expect(add.ok).toBe(true);
    await waitFor(() => engine.mappingViews()[0]?.mappingReady && (engine.mappingViews()[0]?.localPort ?? 0) >= base, 8000, 'TCP sniper ready');
    await waitFor(() => keeper.requests >= 1, 2000, 'initial keeper HEAD');
    const firstLocal = engine.mappingViews()[0].localPort;
    expect(await tcpRoundTrip(firstLocal, 'before-loss')).toBe('echo:before-loss');

    keeper.setHealthy(false);
    await waitFor(() => engine.logs.all().some((e) => e.text.includes('开始自动重新狙击')), 5000, 'auto recovery trigger log');
    keeper.setHealthy(true);
    await waitFor(() => engine.logs.all().some((e) => e.text.includes('PortSniper 已重新锁定')), 6000, 'relocked log');
    await waitFor(() => { const m = engine.mappingViews()[0]; return m?.mappingReady && m.statusKind === 'running' && m.status === '运行中 · PortSniper'; }, 4000, 'recovered mapping ready');
    const recoveredLocal = engine.mappingViews()[0].localPort;
    expect(recoveredLocal).toBeGreaterThanOrEqual(base); expect(recoveredLocal).toBeLessThanOrEqual(base + 15);
    expect(await tcpRoundTrip(recoveredLocal, 'after-loss')).toBe('echo:after-loss');
    expect(((await engine.stopMapping(add.value!)).ok)).toBe(true);
    await waitFor(() => canBindTcp(recoveredLocal), 2000, 'TCP port free after recovered stop');
  });
});

describe('PortSniper 校验与默认行为', () => {
  it('外部端口缺失/无效被拒绝；未勾选时不要求外部端口且不产生 SNIPER 字段影响', async () => {
    const base = await freeUdpBlock(8); const server = await WindowStunServer.start(base); cleanup.push(() => server.close());
    const ws = makeTempWorkspace('nathelper-sniper-validation-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const engine = makeSniperEngine(ws, server.endpoint, tuning(base));
    const invalid = engine.addMapping({ ...sniperInput('udp', 8080, server.endpoint), sniperExternalPort: '1023' });
    expect(invalid.ok).toBe(false); expect(invalid.error ?? '').toContain('外部端口');
    const missing = engine.addMapping({ ...sniperInput('udp', 8080, server.endpoint), sniperExternalPort: '' });
    expect(missing.ok).toBe(false); expect(missing.error ?? '').toContain('外部端口');
    expect(engine.mappingViews()).toHaveLength(0);
    const normal = engine.addMapping({ ...sniperInput('udp', await getFreeUdpPort(), server.endpoint), localPort: '', usePortSniper: false, sniperExternalPort: '' });
    expect(normal.ok).toBe(true);
    const view = engine.mappingViews()[0]; expect(view.usePortSniper).toBe(false); expect(view.sniperExternalPort).toBe(0);
  });
});

describe('PortSniper + UPnP：TCP 命中后为锁定的本地端口补路由器映射（2026-12-23 双重 NAT 回归）', () => {
  it('勾选 UPnP 的 TCP sniper 命中后调用 mapPort(localPort) 并保持 PortSniper 状态；停止时删除该映射', async () => {
    const base = await freeTcpBlock(16); const server = await WindowStunServer.start(base); cleanup.push(() => server.close());
    const keeper = await LocalKeeperServer.start(); cleanup.push(() => keeper.stop());
    const ws = makeTempWorkspace('nathelper-sniper-tcp-upnp-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const backend = net.createServer((socket) => { socket.on('error', () => undefined); socket.on('data', (chunk: Buffer) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))); });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => { backend.close(() => resolve()); }));
    const backendPort = (backend.address() as AddressInfo).port;
    const fakeUpnp = {
      mapCalls: [] as number[], deleteCalls: [] as number[],
      async mapPort(_protocol: 'tcp' | 'udp', internalPort: number) {
        fakeUpnp.mapCalls.push(internalPort);
        return { externalIp: '100.64.25.95', externalPort: internalPort, gateway: { friendlyName: 'stub', serviceType: 'stub', controlUrl: 'http://127.0.0.1/', descriptionUrl: 'http://127.0.0.1/' } };
      },
      async deletePort(_protocol: 'tcp' | 'udp', externalPort: number) { fakeUpnp.deleteCalls.push(externalPort); },
    };
    const store = new SettingsStore(path.join(ws.userData, 'settings.json')); store.patchUiFields({ lastStun: server.endpoint });
    const engine = new Engine({ store, baseDir: ws.scripts, upnp: fakeUpnp as unknown as UpnpManager, keeper: { enabled: true, host: keeper.host, port: keeper.port },
      notify: { recheckMs: 3_600_000, fileLog: false }, tickMs: 20, udpKeepaliveMs: 60_000, tcpKeepaliveMs: 60_000, retryMs: 100, btSweepMs: 60, udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000, sniper: tuning(base) });
    cleanup.push(async () => { await engine.shutdown(); });
    const add = engine.addMapping(sniperInput('tcp', backendPort, server.endpoint, { useUpnp: true }));
    expect(add.ok).toBe(true); const id = add.value!;
    await waitFor(() => { const m = engine.mappingViews()[0]; return m?.mappingReady && m.statusKind === 'running' && m.localPort === base + 3; }, 8000, 'sniper TCP + UPnP mapping ready');
    const m = engine.mappingViews()[0];
    expect(m.useUpnp).toBe(true); expect(m.upnpMapped).toBe(true); expect(m.status).toBe('运行中 · PortSniper');
    expect(fakeUpnp.mapCalls).toContain(base + 3);
    expect(await tcpRoundTrip(base + 3, 'with-upnp')).toBe('echo:with-upnp');
    expect((await engine.stopMapping(id)).ok).toBe(true);
    await waitFor(() => fakeUpnp.deleteCalls.includes(base + 3), 3000, 'UPnP mapping deleted on stop');
    expect(engine.mappingViews()[0].statusKind).toBe('idle');
  });
});
