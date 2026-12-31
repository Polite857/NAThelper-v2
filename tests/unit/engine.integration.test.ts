import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../../src/core/engine';
import { SettingsStore } from '../../src/core/settings-store';
import { NotificationRunner, NotificationRunnerResult } from '../../src/core/notification';
import type { Protocol } from '../../src/shared/types';
import { getFreeDualPort, getFreeTcpPort, getFreeUdpPort, LocalKeeperServer, LocalStunServer, makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

class FakeRunner implements NotificationRunner {
  calls: { script: string; port: number; name: string; id: number }[] = [];
  async run(script: string, port: number, name: string, id: number): Promise<NotificationRunnerResult> { this.calls.push({ script, port, name, id }); return { code: 0 }; }
}

function tcpRoundTrip(port: number, payload: string, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }); let data = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('TCP round trip timeout')); }, timeoutMs);
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    socket.on('data', (chunk: Buffer) => { data += chunk.toString('utf8'); if (data.includes('TCP:')) { clearTimeout(timer); socket.destroy(); resolve(data); } });
    socket.once('connect', () => socket.write(payload));
  });
}

function udpRoundTrip(port: number, payload: string, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4'); const timer = setTimeout(() => { socket.close(); reject(new Error('UDP round trip timeout')); }, timeoutMs);
    socket.once('error', (error) => { clearTimeout(timer); try { socket.close(); } catch { /* ignore */ } reject(error); });
    socket.on('message', (msg) => { clearTimeout(timer); socket.close(); resolve(msg.toString('utf8')); });
    socket.send(payload, port, '127.0.0.1');
  });
}

function fastEngine(ws: { userData: string; scripts: string; root: string }, stun: LocalStunServer, runner: NotificationRunner): { engine: Engine; store: SettingsStore } {
  const store = new SettingsStore(path.join(ws.userData, 'settings.json'));
  store.patchUiFields({ lastStun: stun.endpoint });
  const engine = new Engine({
    store, baseDir: ws.scripts, upnp: null, keeper: { enabled: false },
    notify: { runner, recheckMs: 3_600_000, fileLog: false }, tickMs: 20, udpKeepaliveMs: 1000, tcpKeepaliveMs: 1000, retryMs: 100,
    btSweepMs: 60, udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000,
  });
  return { engine, store };
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function setup(runner = new FakeRunner()): Promise<{ engine: Engine; store: SettingsStore; stun: LocalStunServer; ws: { root: string; userData: string; scripts: string } }> {
  const ws = makeTempWorkspace('nathelper-engine-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const stun = await LocalStunServer.start(); cleanup.push(() => stun.close());
  const { engine, store } = fastEngine(ws, stun, runner); cleanup.push(async () => { await engine.shutdown(); });
  return { engine, store, stun, ws };
}

function mapInput(protocol: Protocol, localPort: number, backendPort: number, stun: string, extra: Record<string, unknown> = {}) {
  return { protocol, localPort: String(localPort), backendHost: '127.0.0.1', backendPort: String(backendPort), name: `${protocol}-${localPort}`, stun, useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false, ...extra };
}

describe('引擎真实套接字：同端口 TCP / UDP 协议隔离', () => {
  it('同时建立同数值端口的 TCP 与 UDP 映射，两种数据分别命中正确后端且互不串流', async () => {
    // 主机上的 BitComet 占用了 UDP 20000，不能为了测试去打断它；改用一个 TCP/UDP 都空闲的端口。
    // 协议是路由键的一部分（mappingKey 单测另外覆盖 20000），与端口号具体数值无关。
    const { engine, stun } = await setup(); const LOCAL = await getFreeDualPort();
    const tcpPayloads: string[] = []; const udpPayloads: string[] = []; const tcpSockets = new Set<net.Socket>();
    const tcpBackend = net.createServer((socket) => { tcpSockets.add(socket); socket.on('close', () => tcpSockets.delete(socket)); socket.on('error', () => undefined); socket.on('data', (chunk: Buffer) => { tcpPayloads.push(chunk.toString('utf8')); socket.write(Buffer.concat([Buffer.from('TCP:'), chunk])); }); });
    await new Promise<void>((resolve, reject) => { tcpBackend.once('error', reject); tcpBackend.listen(0, '127.0.0.1', () => resolve()); });
    const tcpPort = (tcpBackend.address() as AddressInfo).port; cleanup.push(() => new Promise<void>((resolve) => { for (const s of tcpSockets) s.destroy(); tcpBackend.close(() => resolve()); }));
    const udpBackend = dgram.createSocket('udp4'); const udpPort = await getFreeUdpPort();
    await new Promise<void>((resolve, reject) => { udpBackend.once('error', reject); udpBackend.bind(udpPort, '127.0.0.1', () => resolve()); });
    udpBackend.on('message', (msg, rinfo) => { udpPayloads.push(msg.toString('utf8')); udpBackend.send(Buffer.concat([Buffer.from('UDP:'), msg]), rinfo.port, rinfo.address); });
    cleanup.push(() => new Promise<void>((resolve) => { try { udpBackend.close(() => resolve()); } catch { resolve(); } }));

    const tcpAdd = engine.addMapping(mapInput('tcp', LOCAL, tcpPort, stun.endpoint));
    const udpAdd = engine.addMapping(mapInput('udp', LOCAL, udpPort, stun.endpoint));
    expect(tcpAdd.ok).toBe(true); expect(udpAdd.ok).toBe(true);
    await waitFor(() => engine.mappingViews().length === 2 && engine.mappingViews().every((m) => m.mappingReady && m.statusKind === 'running'), 5000, 'both mappings ready');
    expect(engine.mappingViews().map((m) => `${m.protocol}:${m.localPort}`)).toEqual([`tcp:${LOCAL}`, `udp:${LOCAL}`]);
    expect(engine.mappingViews().every((m) => m.publicAddress === `127.0.0.1:${LOCAL}`)).toBe(true);

    expect(await tcpRoundTrip(LOCAL, 'hello-tcp')).toBe('TCP:hello-tcp');
    expect(await udpRoundTrip(LOCAL, 'hello-udp')).toBe('UDP:hello-udp');
    await sleep(80);
    expect(tcpPayloads).toEqual(['hello-tcp']); expect(udpPayloads).toEqual(['hello-udp']);
    expect(tcpPayloads.join('|')).not.toContain('hello-udp'); expect(udpPayloads.join('|')).not.toContain('hello-tcp');

    const duplicateUdp = engine.addMapping(mapInput('udp', LOCAL, udpPort, stun.endpoint));
    const duplicateTcp = engine.addMapping(mapInput('tcp', LOCAL, tcpPort, stun.endpoint));
    expect(duplicateUdp.ok).toBe(false); expect(duplicateUdp.error).toContain('UDP'); expect(duplicateTcp.ok).toBe(false); expect(duplicateTcp.error).toContain('TCP');
    expect(engine.mappingViews().length).toBe(2);
    expect(await tcpRoundTrip(LOCAL, 'again-tcp')).toBe('TCP:again-tcp'); expect(await udpRoundTrip(LOCAL, 'again-udp')).toBe('UDP:again-udp');
    await sleep(80); expect(tcpPayloads).toEqual(['hello-tcp', 'again-tcp']); expect(udpPayloads).toEqual(['hello-udp', 'again-udp']);

    await engine.deleteMapping(tcpAdd.value!);
    await waitFor(() => engine.mappingViews().length === 1 && engine.mappingViews()[0].protocol === 'udp', 2000, 'TCP deleted, UDP remains');
    expect(await udpRoundTrip(LOCAL, 'after-delete')).toBe('UDP:after-delete');
  });
});

describe('引擎持久化与通知脚本重执行', () => {
  it('修改已建立映射的通知脚本仅触发一次，重复提交与路径别名不再触发；设置全部落盘', async () => {
    const runner = new FakeRunner(); const { engine, store, stun, ws } = await setup(runner);
    const script1 = path.join(ws.scripts, 'notify-one.cmd'); const script2 = path.join(ws.scripts, 'notify-two.cmd');
    fs.writeFileSync(script1, '@echo off\r\n', 'ascii'); fs.writeFileSync(script2, '@echo off\r\n', 'ascii');
    const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
    const add = engine.addMapping(mapInput('udp', localPort, backendPort, stun.endpoint, { name: '我的持久化服务', notifyScript: 'notify-one.cmd' }));
    expect(add.ok).toBe(true); const id = add.value!;
    await waitFor(() => engine.mappingViews()[0]?.mappingReady, 3000, 'UDP mapping ready');
    await waitFor(() => runner.calls.length === 1, 2000, 'initial notification');
    expect(runner.calls[0]).toEqual({ script: script1, port: localPort, name: '我的持久化服务', id });
    await waitFor(() => store.get().lastNotifyScript === 'notify-one.cmd', 1000, 'script input persisted');
    expect(store.get().mappingNameHistory[0]).toBe('我的持久化服务'); expect(store.get().lastBackendHost).toBe('127.0.0.1');
    expect(engine.applyNotifyScript(id, 'notify-two.cmd')).toEqual({ ok: true });
    await waitFor(() => runner.calls.length === 2, 2000, 'new script execution');
    expect(runner.calls[1]).toEqual({ script: script2, port: localPort, name: '我的持久化服务', id });
    engine.applyNotifyScript(id, 'notify-two.cmd'); engine.applyNotifyScript(id, script2);
    await sleep(140); expect(runner.calls.length).toBe(2);
    engine.applyNotifyScript(id, 'notify-one.cmd');
    await waitFor(() => runner.calls.length === 3, 2000, 'switching back executes again');
    expect(runner.calls[2]).toEqual({ script: script1, port: localPort, name: '我的持久化服务', id });
    await sleep(100); expect(runner.calls.length).toBe(3);
    expect(store.get().lastNotifyScript).toBe(script1);
    expect(store.lookupNotifyScriptForName('我的持久化服务')).toBe(script1);

    const disk = new SettingsStore(store.filePath);
    expect(disk.get().lastNotifyScript).toBe(script1); expect(disk.get().lastBackendHost).toBe('127.0.0.1');
    expect(disk.get().mappingNameHistory[0]).toBe('我的持久化服务'); expect(disk.lookupNotifyScriptForName('我的持久化服务')).toBe(script1);
    expect(JSON.parse(fs.readFileSync(store.filePath, 'utf8')).version).toBe(1);
  });

  it('UDP 外部端口检查读取运行中映射记录；非法端口当次失败并解除忙状态', async () => {
    const { engine, stun } = await setup(); const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
    const add = engine.addMapping(mapInput('udp', localPort, backendPort, stun.endpoint)); expect(add.ok).toBe(true);
    await waitFor(() => engine.mappingViews()[0]?.mappingReady, 3000, 'mapping ready');
    const good = await engine.checkExternalPort(String(localPort), 'udp');
    expect(good.ok).toBe(true); expect(good.value).toMatchObject({ protocol: 'udp', localPort, extPort: localPort, extIp: '127.0.0.1', fromMapping: true });
    const bad = await engine.checkExternalPort('0', 'udp'); expect(bad.ok).toBe(false); expect(bad.error).toContain('本地端口无效');
    const after = await engine.checkExternalPort(String(localPort), 'udp'); expect(after.ok).toBe(true);
  });
});

describe('TCP 保活与 PROXY protocol 数据流', () => {
  it('同一本地端口的 TCP STUN 保活可连续执行，不会因 TIME_WAIT 卡死', async () => {
    const { engine, stun } = await setup();
    const localPort = await getFreeTcpPort(); const backendPort = await getFreeTcpPort();
    const backend = net.createServer((socket) => { socket.on('error', () => undefined); });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(backendPort, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => backend.close(() => resolve())));
    const add = engine.addMapping(mapInput('tcp', localPort, backendPort, stun.endpoint)); expect(add.ok).toBe(true);
    await waitFor(() => engine.mappingViews()[0]?.mappingReady, 3000, 'TCP mapping ready');
    await waitFor(() => stun.tcpQueries >= 3, 4000, 'repeated TCP STUN keepalive queries');
    const view = engine.mappingViews()[0];
    expect(view.statusKind).toBe('running'); expect(view.publicAddress).toBe(`127.0.0.1:${localPort}`);
    expect(stun.tcpQueries).toBeGreaterThanOrEqual(3); expect(engine.logs.all().map((e) => e.text).join('\n')).not.toContain('EADDRINUSE');
  });

  it('v1 PROXY 头在业务数据前写入本地服务，且真实对端端口与映射入口端口正确', async () => {
    const { engine, stun } = await setup(); const localPort = await getFreeTcpPort(); const backendPort = await getFreeTcpPort();
    let captured = ''; const sockets = new Set<net.Socket>();
    const backend = net.createServer((socket) => {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => { captured += chunk.toString('utf8'); if (captured.includes('\r\n\r\n')) socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK'); });
    });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(backendPort, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); backend.close(() => resolve()); }));
    const add = engine.addMapping(mapInput('tcp', localPort, backendPort, stun.endpoint, { proxyProtocol: true, proxyV1: true }));
    expect(add.ok).toBe(true); await waitFor(() => engine.mappingViews()[0]?.mappingReady, 3000, 'proxy TCP mapping ready');
    const response = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: localPort }); const chunks: string[] = [];
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('proxy round trip timeout')); }, 2500);
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
      socket.on('data', (chunk: Buffer) => { chunks.push(chunk.toString('utf8')); });
      socket.once('close', () => { clearTimeout(timer); resolve(chunks.join('')); });
      socket.once('connect', () => socket.write('GET / HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n'));
    });
    expect(response).toContain('HTTP/1.1 200 OK');
    const lines = captured.split('\r\n'); const header = lines[0].split(' ');
    expect(header.slice(0, 4)).toEqual(['PROXY', 'TCP4', '127.0.0.1', '127.0.0.1']);
    expect(Number(header[4])).toBeGreaterThan(0); expect(Number(header[5])).toBe(localPort);
    expect(lines[1]).toBe('GET / HTTP/1.1');
  });
});

describe('TCP HTTP keeper 保活（默认路径）', () => {
  it('HTTP HEAD 长连接持续保活，STUN 仅初始一次；失败可重试恢复；停止/退出释放连接和本地端口', async () => {
    const ws = makeTempWorkspace('nathelper-keeper-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanup.push(() => stun.close());
    const keeper = await LocalKeeperServer.start(); cleanup.push(() => keeper.stop());
    const store = new SettingsStore(path.join(ws.userData, 'settings.json')); store.patchUiFields({ lastStun: stun.endpoint });
    const engine = new Engine({
      store, baseDir: ws.scripts, upnp: null, keeper: { enabled: true, host: keeper.host, port: keeper.port },
      notify: { runner: new FakeRunner(), recheckMs: 3_600_000, fileLog: false }, tickMs: 20, udpKeepaliveMs: 1000,
      tcpKeepaliveMs: 200, retryMs: 100, btSweepMs: 60, udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000,
    });
    cleanup.push(async () => { await engine.shutdown(); });
    const backend = net.createServer((socket) => { socket.on('error', () => undefined); });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => backend.close(() => resolve())));
    const backendPort = (backend.address() as AddressInfo).port;
    const localPort = await getFreeTcpPort();
    const add = engine.addMapping(mapInput('tcp', localPort, backendPort, stun.endpoint));
    expect(add.ok).toBe(true); const id = add.value!;
    await waitFor(() => !!engine.mappingViews()[0]?.mappingReady && keeper.requests >= 1, 5000, 'HTTP keeper establishes and mapping ready');
    expect(stun.tcpQueries).toBe(1); // STUN 只在 keeper 建立前做一次端点查询
    await waitFor(() => keeper.requests >= 4, 5000, 'repeated HTTP HEAD keepalive');
    const view = engine.mappingViews()[0];
    expect(view.statusKind).toBe('running'); expect(view.status).toBe('运行中');
    expect(view.publicAddress).toBe(`127.0.0.1:${localPort}`);
    expect(stun.tcpQueries).toBe(1); // keeper 活跃后不再做同端口 STUN 探测
    const liveLogs = () => engine.logs.all().map((e) => e.text).join('\n');
    expect(liveLogs()).not.toContain('EADDRINUSE'); expect(liveLogs()).not.toContain('STUN 查询失败'); expect(liveLogs()).not.toContain('保活异常');
    const ka1 = view.lastKeepalive!;
    await waitFor(() => (engine.mappingViews()[0].lastKeepalive ?? 0) > ka1, 3000, 'lastKeepalive advances via HTTP HEAD');
    await waitFor(() => keeper.requests >= 10, 8000, 'long-running HTTP keepalive cycles');
    expect(engine.mappingViews()[0].lastKeepalive!).toBeGreaterThan(ka1);

    // HTTP keeper 故障：连接被销毁 -> 记录异常并按短间隔重试；恢复后无需再次 STUN
    const requestsBeforeFailure = keeper.requests; keeper.setHealthy(false);
    await waitFor(() => liveLogs().includes('HTTP 保活失败'), 5000, 'HTTP keepalive failure logged');
    await waitFor(() => engine.mappingViews()[0].status.includes('保活异常'), 2000, 'failure status is visible');
    keeper.setHealthy(true);
    await waitFor(() => keeper.requests > requestsBeforeFailure && engine.mappingViews()[0].status === '运行中', 5000, 'HTTP keepalive recovers after retry');
    await waitFor(() => engine.mappingViews()[0].statusKind === 'running', 2000, 'running status restored');
    expect(stun.tcpQueries).toBe(1); expect(liveLogs()).not.toContain('EADDRINUSE');

    // HTTP 响应超时路径：静音响应 -> 5 秒超时 -> 断开(RST)后重连 -> 恢复；仍不触发 STUN
    keeper.muted = true;
    await waitFor(() => liveLogs().includes('HTTP 保活请求超时'), 7000, 'HTTP keepalive response timeout logged');
    keeper.muted = false;
    await waitFor(() => engine.mappingViews()[0].status === '运行中', 5000, 'HTTP keepalive recovers after timeout reconnect');
    expect(stun.tcpQueries).toBe(1); expect(liveLogs()).not.toContain('EADDRINUSE');

    // 停止：销毁 keeper 连接、关闭监听，立即可重新绑定本地端口
    await engine.stopMapping(id);
    await waitFor(() => keeper.sockets.size === 0, 2000, 'keeper socket closed after stop');
    const rebind = net.createServer();
    await new Promise<void>((resolve, reject) => { rebind.once('error', reject); rebind.listen(localPort, '0.0.0.0', () => resolve()); });
    await new Promise<void>((resolve) => rebind.close(() => resolve()));

    // 重启：仍能取得端点并继续 HTTP 保活
    const requestsBeforeRestart = keeper.requests;
    expect((await engine.startMapping(id)).ok).toBe(true);
    await waitFor(() => !!engine.mappingViews()[0]?.mappingReady && keeper.requests > requestsBeforeRestart, 5000, 'restarted HTTP keeper');
    await waitFor(() => keeper.requests >= requestsBeforeRestart + 2, 5000, 'restarted keepalive repeats');

    // 退出：keeper 连接关闭，本地端口释放
    await engine.shutdown();
    await waitFor(() => keeper.sockets.size === 0, 2000, 'keeper socket closed after shutdown');
    const rebind2 = net.createServer();
    await new Promise<void>((resolve, reject) => { rebind2.once('error', reject); rebind2.listen(localPort, '0.0.0.0', () => resolve()); });
    await new Promise<void>((resolve) => rebind2.close(() => resolve()));
    expect(liveLogs()).not.toContain('EADDRINUSE');
  });
});
