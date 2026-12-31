import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../../src/core/engine';
import { SettingsStore } from '../../src/core/settings-store';
import { LocalStunServer, getFreeTcpPort, makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } } });

describe('TCP 连接数不设上限（2026-12-23 回归）', () => {
  it('单个映射超过 64 条、三个映射合计超过 256 条连接时仍全部转发，不再出现连接数已达上限', async () => {
    const ws = makeTempWorkspace('nathelper-tcp-no-limit-'); cleanup.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanup.push(() => stun.close());
    const store = new SettingsStore(path.join(ws.userData, 'settings.json')); store.patchUiFields({ lastStun: stun.endpoint });
    const engine = new Engine({ store, baseDir: ws.scripts, upnp: null, keeper: { enabled: false },
      notify: { recheckMs: 3_600_000, fileLog: false }, tickMs: 20, udpKeepaliveMs: 1000, tcpKeepaliveMs: 1000, retryMs: 100,
      btSweepMs: 60, udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000 });
    cleanup.push(async () => { await engine.shutdown(); });
    const backend = net.createServer((socket) => { socket.on('error', () => undefined); socket.on('data', (chunk: Buffer) => socket.write(Buffer.concat([Buffer.from('LIMIT:'), chunk]))); });
    await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', () => resolve()); });
    cleanup.push(() => new Promise<void>((resolve) => { backend.close(() => resolve()); }));
    const backendPort = (backend.address() as net.AddressInfo).port;
    const ports = [await getFreeTcpPort(), await getFreeTcpPort(), await getFreeTcpPort()];
    for (const localPort of ports) {
      const add = engine.addMapping({ protocol: 'tcp', localPort: String(localPort), backendHost: '127.0.0.1', backendPort: String(backendPort),
        name: `tcp-no-limit-${localPort}`, stun: stun.endpoint, useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false });
      expect(add.ok).toBe(true);
    }
    await waitFor(() => engine.mappingViews().length === 3 && engine.mappingViews().every((m) => m.mappingReady && m.statusKind === 'running'), 5000, '3 TCP mappings ready');

    const sockets: net.Socket[] = [];
    const openOne = (port: number, i: number): Promise<void> => new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port }); sockets.push(socket);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`TCP 连接 ${port} #${i} 超时`)); }, 10000);
      let got = '';
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
      socket.on('data', (chunk: Buffer) => {
        got += chunk.toString('utf8');
        if (got.includes(`LIMIT:ping-${i}`)) { clearTimeout(timer); resolve(); }
      });
      socket.once('connect', () => socket.write(`ping-${i}`));
    });

    for (const port of ports) {
      const all: Promise<void>[] = [];
      for (let i = 0; i < 90; i++) all.push(openOne(port, i));
      await Promise.all(all);
    }
    const views = engine.mappingViews();
    expect(views.every((m) => m.connectionCount >= 90)).toBe(true);
    expect(views.reduce((sum, m) => sum + m.connectionCount, 0)).toBeGreaterThan(256);
    expect(engine.logs.all().some((entry) => entry.text.includes('连接数已达上限'))).toBe(false);
    for (const socket of sockets) socket.destroy();
    await sleep(50);
  }, 20000);
});