import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../../src/core/engine';
import { SettingsStore } from '../../src/core/settings-store';
import { MappingRuntime, type MappingRuntimeInit } from '../../src/core/runtime-base';
import { TcpRuntime } from '../../src/core/tcp-runtime';
import type { NotificationRunner, NotificationRunnerResult } from '../../src/core/notification';
import type { UpnpManager, UpnpMappingResult } from '../../src/core/upnp';
import type { ConnectionView, Protocol } from '../../src/shared/types';
import { LocalStunServer, getFreeTcpPort, getFreeUdpPort, makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) { try { await fn(); } catch { /* best effort */ } } });

class InstantRunner implements NotificationRunner {
  calls: { script: string; port: number; mappingId: number }[] = [];
  async run(script: string, port: number, _mapName: string, mappingId: number): Promise<NotificationRunnerResult> {
    this.calls.push({ script, port, mappingId }); return { code: 0 };
  }
}

class GateRuntime extends MappingRuntime {
  beginCalls = 0; cleanupCalls = 0;
  cleanupGate: Promise<void> | null = null;
  failBegin = false;
  protected async begin(_gen: number): Promise<void> { this.beginCalls++; if (this.failBegin) throw new Error('begin boom'); }
  protected async tick(_gen: number): Promise<void> { /* no-op for lifecycle tests */ }
  public async cleanup(): Promise<void> { this.cleanupCalls++; if (this.cleanupGate) await this.cleanupGate; }
  public getConnectionViews(): ConnectionView[] { return []; }
}

function runtimeInit(protocol: Protocol): MappingRuntimeInit {
  return { name: 'gate-runtime', protocol, localPort: 39000, autoPort: false, backendHost: '127.0.0.1', backendPort: 39001,
    stunHost: '127.0.0.1', stunPort: 9, useUpnp: false, proxyProtocol: false, proxyV1: false, btGuard: false, notifyScript: '' };
}

function makeEngine(ws: { userData: string; scripts: string }, stun: LocalStunServer | null = null, upnp: unknown = null, extra: Record<string, unknown> = {}): Engine {
  const store = new SettingsStore(path.join(ws.userData, 'settings.json'));
  if (stun) store.patchUiFields({ lastStun: stun.endpoint });
  const engine = new Engine({
    store, baseDir: ws.scripts, upnp: upnp as UpnpManager | null ?? null,
    keeper: { enabled: false }, notify: { runner: new InstantRunner(), recheckMs: 3_600_000, fileLog: false },
    tickMs: 20, udpKeepaliveMs: 1000, tcpKeepaliveMs: 1000, retryMs: 100, btSweepMs: 60,
    udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000, ...extra,
  });
  cleanups.push(async () => { await engine.shutdown(); });
  return engine;
}

function addInput(protocol: Protocol, localPort: number, backendPort: number, stun: LocalStunServer, extra: Record<string, unknown> = {}) {
  return { protocol, localPort: String(localPort), backendHost: '127.0.0.1', backendPort: String(backendPort), name: `${protocol}-${localPort}`,
    stun: stun.endpoint, useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false, ...extra };
}

describe('MappingRuntime 串行生命周期状态机', () => {
  it('starting/running/stopping/stopped/deleted 状态正确；stopping 期间 start 被拒绝；重复 stop 只做一次 cleanup', async () => {
    const ws = makeTempWorkspace('nathelper-lifecycle-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const engine = makeEngine(ws);
    const rt = new GateRuntime(engine, 9001, runtimeInit('udp'));
    cleanups.push(async () => { await rt.stop(); await rt.destroy(); });
    expect(rt.state).toBe('stopped'); expect(rt.running).toBe(false);
    expect(rt.start()).toBe(true); expect(rt.state).toBe('starting'); expect(rt.running).toBe(true);
    expect(rt.start()).toBe(false); // starting 期间拒绝重复 start
    await waitFor(() => rt.state === 'running', 1000, 'running');
    expect(rt.beginCalls).toBe(1);

    let release!: () => void;
    rt.cleanupGate = new Promise<void>((resolve) => { release = resolve; });
    const stop1 = rt.stop();
    expect(rt.state).toBe('stopping'); expect(rt.running).toBe(false);
    expect(rt.start()).toBe(false); // stopping 时拒绝新 start（不排隊）
    const stop2 = rt.stop();
    await sleep(10);
    expect(rt.cleanupCalls).toBe(1);
    release(); rt.cleanupGate = null;
    await Promise.all([stop1, stop2]);
    expect(rt.state).toBe('stopped'); expect(rt.cleanupCalls).toBe(1);
    expect(rt.statusKind).toBe('idle');

    // 停止完成后可以重新启动；随后 destroy 进入终态 deleted 且不能再 start。
    expect(rt.start()).toBe(true);
    await waitFor(() => rt.state === 'running', 1000, 'rerun after stop');
    const destroy = rt.destroy();
    expect(rt.state).toBe('stopping');
    await destroy;
    expect(rt.state).toBe('deleted'); expect(rt.start()).toBe(false);
    expect(rt.cleanupCalls).toBe(2);
  });

  it('begin 失败后回到 stopped，记录 error 状态，并且可以再次启动', async () => {
    const ws = makeTempWorkspace('nathelper-lifecycle-err-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const engine = makeEngine(ws);
    const rt = new GateRuntime(engine, 9002, runtimeInit('udp'));
    cleanups.push(async () => { await rt.destroy(); });
    rt.failBegin = true;
    expect(rt.start()).toBe(true);
    await waitFor(() => rt.state === 'stopped' && rt.cleanupCalls === 1, 1000, 'begin failure -> stopped');
    expect(rt.statusKind).toBe('error'); expect(rt.status).toContain('begin boom'); expect(rt.running).toBe(false);
    rt.failBegin = false;
    expect(rt.start()).toBe(true);
    await waitFor(() => rt.state === 'running', 1000, 'recover and run');
  });
});

describe('Engine delete / shutdown 并发语义', () => {
  it('deleteMapping 同步从 Map 移除并标记 deleted：并发 start 找不到运行时，不会留下孤儿', async () => {
    const ws = makeTempWorkspace('nathelper-lifecycle-del-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
    const engine = makeEngine(ws, stun);
    const localPort = await getFreeTcpPort(); const backendPort = await getFreeTcpPort();
    const add = engine.addMapping(addInput('tcp', localPort, backendPort, stun));
    expect(add.ok).toBe(true); const id = add.value!;
    await waitFor(() => engine.mappingViews()[0]?.mappingReady === true, 4000, 'tcp mapping ready');
    const runtimes = (engine as unknown as { runtimes: Map<number, MappingRuntime> }).runtimes;
    const rt = runtimes.get(id)!;

    const deletion = engine.deleteMapping(id);
    expect(engine.mappingViews().some((m) => m.id === id)).toBe(false); // Map 已同步移除
    expect(['stopping', 'deleted']).toContain(rt.state);
    const startResult = await engine.startMapping(id);
    expect(startResult.ok).toBe(false); expect(startResult.error).toContain('找不到映射');
    await deletion;
    expect(rt.state).toBe('deleted'); expect(rt.running).toBe(false);
    expect(engine.mappingViews().length).toBe(0);
    const rebind = net.createServer();
    await new Promise<void>((resolve, reject) => { rebind.once('error', reject); rebind.listen(localPort, '0.0.0.0', () => resolve()); });
    await new Promise<void>((resolve) => rebind.close(() => resolve()));
  });

  it('快速并发 start/stop/delete 后无残留运行时；shutdown 后 start/add 被拒绝', async () => {
    const ws = makeTempWorkspace('nathelper-lifecycle-fast-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
    const engine = makeEngine(ws, stun);
    const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
    const add = engine.addMapping(addInput('udp', localPort, backendPort, stun));
    expect(add.ok).toBe(true); const id = add.value!;
    await Promise.all([engine.startMapping(id), engine.stopMapping(id), engine.startMapping(id), engine.stopMapping(id)]);
    await waitFor(() => engine.mappingViews()[0]?.statusKind === 'idle', 2000, 'converged to idle');
    expect(engine.mappingViews()[0].mappingReady).toBe(false);
    const del = await engine.deleteMapping(id); expect(del.ok).toBe(true);
    expect(engine.mappingViews().length).toBe(0);

    const add2 = engine.addMapping(addInput('udp', await getFreeUdpPort(), await getFreeUdpPort(), stun));
    expect(add2.ok).toBe(true); const id2 = add2.value!;
    await waitFor(() => engine.mappingViews()[0]?.mappingReady === true, 4000, 'second mapping ready');
    const shutdownPromise = engine.shutdown();
    const blockedStart = await engine.startMapping(id2);
    expect(blockedStart.ok).toBe(false); expect(blockedStart.error).toContain('退出');
    const blockedAdd = engine.addMapping(addInput('udp', await getFreeUdpPort(), await getFreeUdpPort(), stun));
    expect(blockedAdd.ok).toBe(false); expect(blockedAdd.error).toContain('退出');
    const blockedDelete = await engine.deleteMapping(id2);
    expect(blockedDelete.ok).toBe(false); expect(blockedDelete.error).toContain('退出');
    await shutdownPromise;
    expect(engine.mappingViews()[0]?.statusKind).toBe('idle');
  });
});

interface FakeUpnpState {
  mapCalls: { protocol: Protocol; port: number }[];
  deletes: number[];
  rules: Set<string>;
  ops: string[];
  gate: Promise<void> | null;
  entered: number;
}

class FakeUpnp {
  state: FakeUpnpState = { mapCalls: [], deletes: [], rules: new Set(), ops: [], gate: null, entered: 0 };
  async mapPort(protocol: Protocol, internalPort: number): Promise<UpnpMappingResult> {
    this.state.mapCalls.push({ protocol, port: internalPort });
    this.state.ops.push(`map-start:${internalPort}`);
    this.state.entered++;
    if (this.state.gate) await this.state.gate;
    this.state.rules.add(`${protocol}:${internalPort}`);
    this.state.ops.push(`map-done:${internalPort}`);
    return { externalIp: '113.75.16.10', externalPort: internalPort,
      gateway: { friendlyName: 'fake', serviceType: 'urn:schemas-upnp-org:service:WANIPConnection:1', controlUrl: 'http://127.0.0.1:1/ctl', descriptionUrl: 'http://127.0.0.1:1/d.xml' } };
  }
  async deletePort(protocol: Protocol, externalPort: number): Promise<void> {
    this.state.deletes.push(externalPort); this.state.rules.delete(`${protocol}:${externalPort}`); this.state.ops.push(`delete:${externalPort}`);
  }
}

describe('UPnP in-flight 请求与停止/重启 generation 校验', () => {
  for (const protocol of ['udp', 'tcp'] as Protocol[]) {
    it(`${protocol}: mapPort 尚未返回时 stop，等它返回后立刻 deletePort；stopping 期间 start 被拒绝，重启后的新规则不被旧清理误删`, async () => {
      const ws = makeTempWorkspace(`nathelper-upnp-${protocol}-`); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
      const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
      const fake = new FakeUpnp();
      let release!: () => void;
      fake.state.gate = new Promise<void>((resolve) => { release = resolve; });
      const engine = makeEngine(ws, stun, fake);
      const localPort = protocol === 'udp' ? await getFreeUdpPort() : await getFreeTcpPort();
      const backendPort = protocol === 'udp' ? await getFreeUdpPort() : await getFreeTcpPort();
      const add = engine.addMapping(addInput(protocol, localPort, backendPort, stun, { useUpnp: true }));
      expect(add.ok).toBe(true); const id = add.value!;
      await waitFor(() => fake.state.entered === 1, 3000, 'slow mapPort entered');

      const stopping = engine.stopMapping(id);
      await waitFor(() => (engine as unknown as { runtimes: Map<number, MappingRuntime> }).runtimes.get(id)!.state === 'stopping', 1000, 'stopping');
      const startWhileStopping = await engine.startMapping(id);
      expect(startWhileStopping.ok).toBe(false); expect(startWhileStopping.error).toContain('正在停止');
      await sleep(30);
      expect(fake.state.deletes).not.toContain(localPort); // cleanup 还在等 in-flight Promise
      release(); fake.state.gate = null;
      const stopRes = await stopping;
      expect(stopRes.ok).toBe(true);
      expect(fake.state.deletes).toContain(localPort); // mapPort 返回时发现 generation 已失效 → 立即反向删除
      expect(fake.state.rules.size).toBe(0);
      expect(fake.state.ops.indexOf(`delete:${localPort}`)).toBeLessThan(fake.state.ops.length);
      const rt = (engine as unknown as { runtimes: Map<number, MappingRuntime> }).runtimes.get(id)!;
      expect(rt.state).toBe('stopped'); expect(rt.mappingReady).toBe(false);

      await sleep(60); expect(fake.state.mapCalls.length).toBe(1); // 停止后不再续约/重跑

      expect((await engine.startMapping(id)).ok).toBe(true); // 旧清理完全结束后才允许新运行
      await waitFor(() => fake.state.mapCalls.length === 2, 3000, 'new run mapPort');
      await waitFor(() => fake.state.rules.has(`${protocol}:${localPort}`), 2000, 'new run rule established');
      expect(fake.state.deletes.filter((p) => p === localPort).length).toBe(1); // 旧清理只删过一次，未误删新规则
      const secondDeleteIndex = fake.state.ops.lastIndexOf(`delete:${localPort}`);
      const secondMapIndex = fake.state.ops.lastIndexOf(`map-start:${localPort}`);
      expect(secondDeleteIndex).toBeLessThan(secondMapIndex);
    });
  }

  it('UPnP manager 并发 ensureGateway 共享同一个 in-flight 发现 Promise', async () => {
    const http = await import('node:http');
    const service = 'urn:schemas-upnp-org:service:WANIPConnection:1';
    const server = http.createServer((req, res) => {
      if (req.url === '/rootDesc.xml') { res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(`<?xml version="1.0"?><root><device><friendlyName>Single Flight</friendlyName><serviceList><service><serviceType>${service}</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></root>`); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address() as import('node:net').AddressInfo;
    const { UpnpManager } = await import('../../src/core/upnp');
    let discoveries = 0;
    const manager = new UpnpManager({ discoverLocation: async () => { discoveries++; await sleep(60); return `http://127.0.0.1:${address.port}/rootDesc.xml`; }, gatewayCacheMs: 60_000 });
    const [a, b, c] = await Promise.all([manager.ensureGateway(), manager.ensureGateway(), manager.ensureGateway()]);
    expect(discoveries).toBe(1); expect(a).toBe(b); expect(b).toBe(c);
    expect(a.friendlyName).toBe('Single Flight');
    expect(discoveries).toBe(1);
  });
});

describe('NAT-1 / NAT-2 回归：UPnP 关停可取消且有总预算；sniper 交接失败不泄漏 socket', () => {
  it('shutdown 会 abort 在途 mapPort，并在预算内删除已申请端口（不等 5 秒 HTTP 超时/外壳强杀）', async () => {
    const ws = makeTempWorkspace('nathelper-upnp-abort-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
    const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
    let entered!: () => void; const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const deletes: number[] = []; let aborted = false;
    const fakeUpnp = {
      mapPort: (_protocol: Protocol, _port: number, signal?: AbortSignal) => new Promise<UpnpMappingResult>((_resolve, reject) => {
        entered();
        signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
      }),
      deletePort: async (_protocol: Protocol, port: number) => { deletes.push(port); },
    };
    const engine = makeEngine(ws, stun, fakeUpnp);
    expect(engine.addMapping(addInput('udp', localPort, backendPort, stun, { useUpnp: true })).ok).toBe(true);
    await enteredP;
    const started = Date.now();
    await engine.shutdown();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(aborted).toBe(true);
    expect(deletes).toContain(localPort);
  });

  it('忽略取消信号的 mapPort 也不能让 engine.shutdown 超过总预算', async () => {
    const ws = makeTempWorkspace('nathelper-upnp-budget-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
    const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
    let entered!: () => void; const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const fakeUpnp = { mapPort: () => { entered(); return new Promise<UpnpMappingResult>(() => { /* never settles */ }); }, deletePort: async () => undefined };
    const engine = makeEngine(ws, stun, fakeUpnp, { shutdownBudgetMs: 200 });
    expect(engine.addMapping(addInput('udp', localPort, backendPort, stun, { useUpnp: true })).ok).toBe(true);
    await enteredP;
    const started = Date.now();
    await engine.shutdown();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(engine.logs.all().some((entry) => entry.text.includes('超过 200ms 预算'))).toBe(true);
  });

  it('handoffSniperHit 的 bindServer 抛错时会销毁 stunSocket 并清空 sniperHitSocket', async () => {
    const ws = makeTempWorkspace('nathelper-sniper-bind-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const engine = makeEngine(ws);
    const rt = new TcpRuntime(engine, 99123, runtimeInit('tcp'));
    cleanups.push(async () => { await rt.destroy(); });
    const socket = new EventEmitter() as any;
    socket.destroyed = false;
    socket.destroy = () => { socket.destroyed = true; };
    (rt as any).bindServer = async () => { throw new Error('bind failed'); };
    const hit: any = { tcpSocket: socket, localPort: 39000 };
    await expect((rt as any).handoffSniperHit(rt.generation, hit)).rejects.toThrow('bind failed');
    expect(socket.destroyed).toBe(true);
    expect((rt as any).sniperHitSocket).toBeNull();
  });
});
