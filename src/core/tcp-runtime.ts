/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import net from 'node:net';
import { randomInt } from 'node:crypto';
import type { ConnectionView } from '../shared/types';
import { intToIpv4, ipv4ToInt, isLoopbackHost, isPublicIpv4, isValidIpv4, parseEndpoint } from '../shared/validation';
import { MappingRuntime, type MappingRuntimeInit } from './runtime-base';
import { buildProxyHeader } from './proxy-protocol';
import { localAddressForDestination, probeTcpPort, resolveIpv4 } from './stun';
import type { Engine } from './engine';
import { PortSniperSession, type PortSniperHit, type PortSniperProgress } from './portsniper';

interface TcpConnection {
  id: number; client: net.Socket; backend: net.Socket | null; peerIp: string; peerPort: number; peerText: string;
  startedAt: number; lastActive: number; bytesIn: number; bytesOut: number; closing: boolean; connectTimer: NodeJS.Timeout | null;
}

function normalizePeerIp(address: string | undefined): string | null {
  if (!address) return null;
  let ip = address;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return isValidIpv4(ip) ? ip : null;
}

export class TcpRuntime extends MappingRuntime {
  private server: net.Server | null = null;
  private connections = new Map<number, TcpConnection>();
  private nextConnectionId = 1;
  private stunIp = '';
  private backendIp = '';
  private nextKeepaliveAt = 0;
  private upnpNextAt = 0;
  private consecutiveFails = 0;
  private lastWarningAt = 0;
  private lastBlackLogAt = 0;
  private blackRejected = 0;
  private keeper: net.Socket | null = null;
  private keeperConnecting: net.Socket | null = null;
  private keeperResponses = 0;
  private keeperRx = '';
  private keeperWaiters: Array<() => void> = [];
  private upnpExtPortRecorded = 0;
  private upnpInflight: Promise<void> | null = null;
  private upnpAbort: AbortController | null = null;
  private upnpInflightSelfDeleted = false;
  private sniperSession: PortSniperSession | null = null;
  private sniperRun: Promise<PortSniperHit | null> | null = null;
  private sniperHitSocket: net.Socket | null = null;
  private sniperKeepaliveFailures = 0;

  constructor(engine: Engine, id: number, config: MappingRuntimeInit) { super(engine, id, config); }

  protected async begin(gen: number): Promise<void> {
    this.log(uiText("[{0}] 启动 TCP 映射，STUN={1}:{2}，服务={3}:{4}{5}", { 0: this.name, 1: this.stunHost, 2: this.stunPort, 3: this.backendHost, 4: this.backendPort, 5: this.usePortSniper ? uiText("，PortSniper 外部端口 {0}", { 0: this.sniperExternalPort }) : '' }));
    try { this.stunIp = await resolveIpv4(this.stunHost); } catch (error) { throw new Error(uiText("STUN 服务器解析失败: {0}", { 0: error instanceof Error ? error.message : String(error) })); }
    if (!this.isActive(gen)) return;
    try { this.backendIp = await resolveIpv4(this.backendHost); } catch (error) { throw new Error(uiText("服务地址解析失败: {0}", { 0: error instanceof Error ? error.message : String(error) })); }
    if (!this.isActive(gen)) return;
    if (this.usePortSniper) { await this.beginSniper(gen); return; }
    if (!this.autoPort && this.localPort === this.backendPort && isLoopbackHost(this.backendHost)) {
      throw new Error(uiText("本地端口不能与服务端口相同（会形成回环）"));
    }
    await this.bindServer(gen);
    if (!this.isActive(gen)) return;
    this.nextKeepaliveAt = 0; this.upnpNextAt = 0; this.consecutiveFails = 0;
    this.setStatus('waiting', uiText("TCP 正在监听本地端口 {0}", { 0: this.localPort }));
    this.log(uiText("[{0}] TCP 正在监听本地端口 {1}", { 0: this.name, 1: this.localPort }));
  }

  private async bindServer(gen: number, forcedPort?: number): Promise<void> {
    const explicit = forcedPort !== undefined;
    const tries = explicit ? 1 : this.autoPort ? 100 : 1;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (!this.isActive(gen)) return;
      const candidate = explicit ? forcedPort! : this.autoPort ? randomInt(1024, 65536) : this.localPort;
      if (explicit && candidate === this.backendPort && isLoopbackHost(this.backendHost)) throw new Error(uiText("PortSniper 选中的本地端口 {0} 与服务端口相同，会形成回环", { 0: candidate }));
      if (!explicit && this.autoPort && candidate === this.backendPort && isLoopbackHost(this.backendHost)) continue;
      const server = net.createServer({ allowHalfOpen: true });
      server.on('connection', (socket) => this.handleInbound(gen, server, socket));
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => reject(error);
          server.once('error', onError);
          server.listen({ port: candidate, host: '0.0.0.0' }, () => { server.off('error', onError); resolve(); });
        });
      } catch (error) {
        lastError = error; try { server.close(); } catch { /* ignore */ }
        if (!this.isActive(gen)) return;
        if (explicit || !this.autoPort) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new Error(uiText("TCP 本地端口 {0} 绑定失败: {1}", { 0: candidate, 1: msg }));
        }
        continue;
      }
      if (!this.isActive(gen)) { try { server.close(); } catch { /* ignore */ } return; }
      this.server = server; this.localPort = candidate;
      server.on('error', (error) => { if (this.isActive(gen)) this.log(uiText("[{0}] TCP 监听错误: {1}", { 0: this.name, 1: error.message }), 'warn'); });
      return;
    }
    if (lastError instanceof Error) throw new Error(uiText("无法找到可用的 TCP 本地端口: {0}", { 0: lastError.message }));
    throw new Error(uiText("无法找到可用的 TCP 本地端口"));
  }

  private createSniperSession(gen: number): PortSniperSession {
    const excluded = this.engine.reservedLocalPorts('tcp', this.id);
    if (isLoopbackHost(this.backendHost)) excluded.push(this.backendPort);
    return new PortSniperSession({
      protocol: 'tcp', targetExternalPort: this.sniperExternalPort, stunHost: this.stunHost, stunPort: this.stunPort,
      tuning: this.engine.sniperTuning, excludedLocalPorts: excluded,
      log: (text, level) => this.log(`[${this.name}] ${text}`, level ?? 'info'),
      onProgress: (progress) => this.onSniperProgress(gen, progress),
    });
  }

  private onSniperProgress(gen: number, progress: PortSniperProgress): void {
    if (!this.isActive(gen)) return;
    this.applySniperProgress(progress);
    if (progress.phase === 'searching') this.setStatus('waiting', uiText("PortSniper 打洞中 · 已尝试 {0} 次", { 0: progress.attempts }));
    else if (progress.phase === 'probing') this.setStatus('waiting', uiText("PortSniper 正在探测分配窗口…"));
    else if (progress.phase === 'waiting-window') this.setStatus('waiting', uiText("PortSniper 等待分配窗口变化"));
    else if (progress.phase === 'retry-wait') this.setStatus('waiting', uiText("PortSniper 本轮未命中，等待重试"));
    else if (progress.phase === 'locked') this.setStatus('waiting', uiText("PortSniper 已锁定 · 正在接管转发…"));
    else if (progress.phase === 'error') this.setStatus('error', uiText("错误: {0}", { 0: progress.lastError ?? uiText("PortSniper 失败") }));
  }

  private destroySniperHit(hit: PortSniperHit): void {
    const socket = hit.tcpSocket; if (!socket) return; hit.tcpSocket = null;
    this.destroySniperSocket(socket);
  }

  private destroySniperSocket(socket: net.Socket): void {
    if (this.sniperHitSocket === socket) this.sniperHitSocket = null;
    try { socket.removeAllListeners(); socket.on('error', () => undefined); if (!socket.destroyed) socket.destroy(); } catch { /* ignore */ }
  }

  /** 命中后：先同端口监听，再用 FIN 把 STUN 连接持有的映射交给 NAThelper 的 HTTP keeper；
   *  若启用 UPnP，还要为锁定的本地端口补一条路由器端口映射（本地网关一层的 NAT，双重 NAT 必需）。 */
  private async handoffSniperHit(gen: number, hit: PortSniperHit): Promise<void> {
    const stunSocket = hit.tcpSocket;
    if (!stunSocket) throw new Error(uiText("PortSniper 命中但未返回 TCP STUN socket"));
    hit.tcpSocket = null; this.sniperHitSocket = stunSocket;
    this.localPort = hit.localPort;
    let handedOff = false;
    try {
      await this.bindServer(gen, hit.localPort);
      if (!this.isActive(gen)) return;
      await this.closeSniperStunSocket(stunSocket);
      handedOff = true;
      if (this.sniperHitSocket === stunSocket) this.sniperHitSocket = null;
      if (!this.isActive(gen)) return;
      this.nextKeepaliveAt = 0; this.upnpNextAt = Number.POSITIVE_INFINITY; this.consecutiveFails = 0;
      this.setStatus('waiting', uiText("PortSniper 已锁定 {0}:{1}，正在建立 HTTP 保活…", { 0: hit.endpoint.address, 1: hit.targetExternalPort }));
      const opened = await this.openKeeper(gen);
      if (!this.isActive(gen)) return;
      if (!opened) throw new Error(uiText("PortSniper 已命中外部端口 {0}（本地 {1}），但建立 HTTP keeper 失败", { 0: hit.targetExternalPort, 1: hit.localPort }));
      const pingError = await this.pingKeeper(gen);
      if (!this.isActive(gen)) return;
      if (pingError) throw new Error(uiText("PortSniper 已命中外部端口 {0}，但 HTTP keeper 首次保活失败: {1}", { 0: hit.targetExternalPort, 1: pingError }));
      const now = this.engine.now();
      this.consecutiveFails = 0; this.sniperKeepaliveFailures = 0; this.lastWarningAt = 0;
      this.nextKeepaliveAt = now + this.engine.tcpKeepaliveMs;
      this.engine.reportStun(this, hit.endpoint);
      if (this.useUpnp && this.engine.upnp) {
        await this.runUpnp(gen);
        if (!this.isActive(gen)) return;
        if (!this.upnpMapped) this.log(uiText("[{0}] PortSniper 已命中外部端口 {1}，但路由器 UPnP 映射未建立；本机经路由器入网（双重 NAT）时外部可能仍连不进来", { 0: this.name, 1: hit.targetExternalPort }), 'warn');
      }
      if (this.isActive(gen) && this.statusKind !== 'error') this.setStatus('running', uiText("运行中 · PortSniper"));
      this.log(uiText("[{0}] TCP 转发已就绪：本地端口 {1} → {2}:{3}（PortSniper 外部端口 {4}，HTTP keeper 已连接{5}）", { 0: this.name, 1: this.localPort, 2: this.backendHost, 3: this.backendPort, 4: hit.targetExternalPort, 5: this.upnpMapped ? uiText("，UPnP 已映射") : '' }), 'success');
    } finally {
      // bindServer 抛错/停止时 socket 仍归本函数所有：必须销毁，否则 sniperHitSocket 被清空后
      // cleanup 再也找不到它，这个连着 STUN/占着本地端口的 socket 会泄漏到进程退出。
      if (!handedOff) this.destroySniperSocket(stunSocket);
      else if (this.sniperHitSocket === stunSocket) this.sniperHitSocket = null;
    }
  }

  private async closeSniperStunSocket(socket: net.Socket): Promise<void> {
    if (socket.destroyed) return;
    await new Promise<void>((resolve) => {
      let done = false; let timer: NodeJS.Timeout | undefined;
      const finish = () => { if (done) return; done = true; if (timer) clearTimeout(timer); socket.removeListener('close', finish); resolve(); };
      socket.once('close', finish);
      socket.on('error', () => undefined);
      try { socket.removeAllListeners('data'); socket.end(); } catch { finish(); }
      timer = setTimeout(() => { try { if (!socket.destroyed) socket.destroy(); } catch { /* ignore */ } finish(); }, 500);
      timer.unref?.();
    });
  }

  private async beginSniper(gen: number): Promise<void> {
    this.setStatus('waiting', uiText("PortSniper 正在探测并打洞到外部端口 {0}…", { 0: this.sniperExternalPort }));
    const session = this.createSniperSession(gen); this.sniperSession = session;
    const run = session.run(); this.sniperRun = run;
    let hit: PortSniperHit | null;
    try { hit = await run; }
    catch (error) {
      if (this.sniperSession === session) this.sniperSession = null;
      if (this.sniperRun === run) this.sniperRun = null;
      if (!this.isActive(gen)) return;
      throw new Error(uiText("PortSniper 打洞失败: {0}", { 0: error instanceof Error ? error.message : String(error) }));
    }
    if (this.sniperSession === session) this.sniperSession = null;
    if (this.sniperRun === run) this.sniperRun = null;
    if (!this.isActive(gen)) { if (hit) this.destroySniperHit(hit); return; }
    if (!hit) throw new Error(uiText("PortSniper 未取得命中结果（已停止）"));
    await this.handoffSniperHit(gen, hit);
  }

  private async closeListenerForRecovery(): Promise<void> {
    for (const conn of [...this.connections.values()]) this.finishConnection(conn);
    const server = this.server; this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      let done = false; const finish = () => { if (done) return; done = true; resolve(); };
      const timer = setTimeout(finish, 1500); timer.unref?.();
      try { server.close(() => { clearTimeout(timer); finish(); }); } catch { clearTimeout(timer); finish(); }
    });
  }

  /** TCP 保活连续失败后的自动重新狙击：关闭旧 listener/keeper 释放端口，再复用同一 PortSniper 会话重新锁定。 */
  private async recoverSniper(gen: number): Promise<void> {
    if (!this.isActive(gen) || this.sniperSession) return;
    this.log(uiText("[{0}] PortSniper 保活连续失败 {1} 次，关闭旧 listener/keeper，开始自动重新打洞", { 0: this.name, 1: this.consecutiveFails }), 'warn');
    this.dropKeeper();
    if (this.keeperConnecting) { const pending = this.keeperConnecting; this.keeperConnecting = null; try { pending.destroy(); } catch { /* ignore */ } }
    await this.closeListenerForRecovery();
    if (!this.isActive(gen)) return;
    // 重新狙击会换本地端口：旧的 UPnP 映射（外部=旧本地端口）必须先删掉，防止路由器残留端口规则。
    if (this.useUpnp && this.engine.upnp) {
      const oldExtPort = this.upnpExtPortRecorded || this.localPort;
      if (oldExtPort) await this.deleteUpnpPort(oldExtPort);
      if (!this.isActive(gen)) return;
      this.upnpExtPortRecorded = 0; this.upnpMapped = false; this.upnpExtIp = ''; this.upnpExtPort = 0; this.upnpIsPublic = false;
    }
    this.localPort = 0; this.mappingReady = false; this.stunEndpoint = null; this.publicAddress = '';
    this.consecutiveFails = 0; this.nextKeepaliveAt = 0; this.upnpNextAt = Number.POSITIVE_INFINITY;
    this.setStatus('waiting', uiText("PortSniper 锁定已丢失，正在重新打洞到外部端口 {0}…", { 0: this.sniperExternalPort }));
    const session = this.createSniperSession(gen); this.sniperSession = session;
    const run = session.run(); this.sniperRun = run;
    let hit: PortSniperHit | null;
    try { hit = await run; }
    catch (error) {
      if (this.sniperSession === session) this.sniperSession = null;
      if (this.sniperRun === run) this.sniperRun = null;
      if (!this.isActive(gen)) return;
      this.log(uiText("[{0}] PortSniper 自动重新打洞失败: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn');
      this.nextKeepaliveAt = this.engine.now() + this.engine.retryMs;
      this.setStatus('waiting', uiText("PortSniper 重新打洞失败，稍后自动重试"));
      return;
    }
    if (this.sniperSession === session) this.sniperSession = null;
    if (this.sniperRun === run) this.sniperRun = null;
    if (!this.isActive(gen)) { if (hit) this.destroySniperHit(hit); return; }
    if (!hit) { this.nextKeepaliveAt = this.engine.now() + this.engine.retryMs; return; }
    try {
      await this.handoffSniperHit(gen, hit);
      if (this.isActive(gen)) this.log(uiText("[{0}] PortSniper 已重新锁定：外部 {1}:{2} ← 本地端口 {3}", { 0: this.name, 1: hit.endpoint.address, 2: hit.targetExternalPort, 3: hit.localPort }), 'success');
    } catch (error) {
      if (!this.isActive(gen)) return;
      this.log(uiText("[{0}] PortSniper 重新命中后交接失败: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn');
      this.dropKeeper(); await this.closeListenerForRecovery();
      if (!this.isActive(gen)) return;
      this.localPort = 0; this.mappingReady = false; this.stunEndpoint = null; this.publicAddress = '';
      this.nextKeepaliveAt = this.engine.now() + this.engine.retryMs;
      this.setStatus('waiting', uiText("PortSniper 重新打洞交接失败，稍后自动重试"));
    }
  }


  protected async tick(gen: number): Promise<void> {
    if (!this.isActive(gen) || this.tickBusy) return;
    this.tickBusy = true;
    try {
      let now = this.engine.now();
      if (this.useUpnp && this.engine.upnp && now >= this.upnpNextAt) {
        await this.runUpnp(gen);
        if (!this.isActive(gen)) return;
      }
      now = this.engine.now();
      // PortSniper TCP：锁定丢失/重新狙击失败后 listener 为空时，由本 tick 按退避定时重试（无额外线程）。
      if (this.usePortSniper && !this.server && now >= this.nextKeepaliveAt) {
        await this.recoverSniper(gen);
        if (!this.isActive(gen)) return;
        now = this.engine.now();
      }
      if (now >= this.nextKeepaliveAt && this.server) {
        this.nextKeepaliveAt = now + this.engine.retryMs;
        if (this.engine.keeper.enabled || this.usePortSniper) await this.keepaliveViaHttp(gen);
        else await this.keepaliveViaStun(gen);
        if (!this.isActive(gen)) return;
        if (this.usePortSniper && this.consecutiveFails >= 3 && this.server && !this.sniperSession) {
          this.log(uiText("[{0}] TCP 保活连续失败 {1} 次，开始自动重新狙击", { 0: this.name, 1: this.consecutiveFails }), 'warn');
          await this.recoverSniper(gen);
          if (!this.isActive(gen)) return;
        }
      }
      now = this.engine.now();
      if (this.mappingReady && now - (this.lastKeepalive ?? now) > 90_000 && now - this.lastWarningAt > 30_000) {
        this.lastWarningAt = now;
        const label = this.engine.keeper.enabled ? 'HTTP' : 'STUN';
        this.log(uiText("[{0}] 警告: {1} 保活已超过 90 秒未成功，仍继续重试", { 0: this.name, 1: label }), 'warn');
        this.setStatus('running', uiText("运行中 · {0} 保活异常", { 0: label }));
      }
    } finally { this.tickBusy = false; }
  }

  /** 旧模式（测试/禁用 keeper）：每轮用一个临时同端口 TCP 连接向 STUN 查询端点并保活。 */
  private async keepaliveViaStun(gen: number): Promise<void> {
    try {
      const localAddress = await localAddressForDestination(this.stunIp, this.stunPort);
      if (!this.isActive(gen)) return;
      const endpoint = await probeTcpPort(this.stunIp, this.stunPort, { localPort: this.localPort, localAddress });
      if (!this.isActive(gen)) return;
      this.consecutiveFails = 0; this.stunOkCount++; this.engine.reportStun(this, endpoint);
      this.nextKeepaliveAt = this.engine.now() + this.engine.tcpKeepaliveMs;
    } catch (error) {
      if (!this.isActive(gen)) return;
      this.scheduleKeepaliveFailure(uiText("STUN 查询失败: {0}", { 0: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** 旧版 HTTP 保活：同端口的常驻连接定期 HEAD。STUN 仅在尚未拿到端点时用一次临时连接，避免与 keeper 抢本地端口。 */
  private async keepaliveViaHttp(gen: number): Promise<void> {
    if (!this.stunEndpoint) {
      try {
        const localAddress = await localAddressForDestination(this.stunIp, this.stunPort);
        if (!this.isActive(gen)) return;
        const endpoint = await probeTcpPort(this.stunIp, this.stunPort, { localPort: this.localPort, localAddress });
        if (!this.isActive(gen)) return;
        this.consecutiveFails = 0; this.stunOkCount++; this.engine.reportStun(this, endpoint);
      } catch (error) {
        if (!this.isActive(gen)) return;
        this.scheduleKeepaliveFailure(uiText("STUN 查询失败: {0}", { 0: error instanceof Error ? error.message : String(error) }));
        return;
      }
    }
    if (!this.isActive(gen)) return;
    let message: string | null;
    try { message = await this.pingKeeper(gen); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    if (!this.isActive(gen)) return;
    if (message) { this.scheduleKeepaliveFailure(uiText("HTTP 保活失败: {0}", { 0: message })); return; }
    this.consecutiveFails = 0;
    this.lastKeepalive = this.engine.now();
    this.nextKeepaliveAt = this.lastKeepalive + this.engine.tcpKeepaliveMs;
    if (this.running && this.statusKind !== 'error') {
      if (this.mappingReady) this.setStatus('running', this.usePortSniper ? uiText("运行中 · PortSniper") : (this.upnpMapped ? uiText("运行中 · UPnP") : uiText("运行中")));
      else this.setStatus('waiting', uiText("TCP 正在监听本地端口 {0}，等待 STUN 响应…", { 0: this.localPort }));
    }
  }

  private scheduleKeepaliveFailure(detail: string): void {
    const now = this.engine.now();
    this.stunFailCount++; this.consecutiveFails++;
    const factor = this.consecutiveFails >= 3 ? 4 : (this.consecutiveFails === 2 ? 2 : 1);
    const delay = Math.min(this.engine.tcpKeepaliveMs, this.engine.retryMs * factor);
    this.nextKeepaliveAt = now + delay;
    if (this.consecutiveFails === 1 || this.consecutiveFails % 10 === 0) {
      this.log(uiText("[{0}] TCP 保活异常 / {1}（{2} 秒后重试）", { 0: this.name, 1: detail, 2: Math.round(delay / 1000) }), 'warn');
    }
    if (this.mappingReady) this.setStatus('running', uiText("运行中 · {0} 保活异常", { 0: this.engine.keeper.enabled ? 'HTTP' : 'STUN' }));
    else this.setStatus('waiting', uiText("TCP 正在监听本地端口 {0}，等待 STUN 响应…", { 0: this.localPort }));
  }

  private notifyKeeperWaiters(): void {
    for (const wake of [...this.keeperWaiters]) wake();
  }

  private async waitForKeeperResponse(socket: net.Socket, expected: number, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const wake = () => {
        if (settled) return;
        if (this.keeperResponses >= expected) { settled = true; cleanup(); resolve(true); }
        else if (this.keeper !== socket || socket.destroyed) { settled = true; cleanup(); resolve(false); }
      };
      const cleanup = () => {
        clearTimeout(timer);
        const index = this.keeperWaiters.indexOf(wake);
        if (index >= 0) this.keeperWaiters.splice(index, 1);
      };
      timer = setTimeout(() => { if (settled) return; settled = true; cleanup(); resolve(false); }, timeoutMs);
      this.keeperWaiters.push(wake);
      wake();
    });
  }

  private dropKeeper(socket: net.Socket | null = this.keeper): void {
    if (this.keeper && (!socket || this.keeper === socket)) this.keeper = null;
    if (socket) {
      try {
        socket.removeAllListeners(); socket.on('error', () => undefined);
        // keeper 的本地端口要与 listener 共用；正常 FIN 会留下 TIME_WAIT，下一次同端口重连就会 EADDRINUSE。
        if (socket.destroyed) socket.destroy(); else socket.resetAndDestroy();
      } catch { try { socket.destroy(); } catch { /* ignore */ } }
    }
    this.notifyKeeperWaiters();
  }

  private attachKeeper(socket: net.Socket): void {
    this.keeper = socket;
    this.keeperResponses = 0;
    this.keeperRx = '';
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      if (this.keeper !== socket) return;
      this.keeperRx += chunk.toString('latin1');
      for (;;) {
        const end = this.keeperRx.indexOf('\r\n\r\n');
        if (end < 0) break;
        const header = this.keeperRx.slice(0, end);
        this.keeperRx = this.keeperRx.slice(end + 4);
        if (header.startsWith('HTTP/')) { this.keeperResponses++; this.notifyKeeperWaiters(); }
      }
    });
    socket.on('end', () => {
      if (this.keeper !== socket) return;
      this.keeper = null; this.notifyKeeperWaiters();
    });
    socket.on('close', () => {
      if (this.keeper === socket) this.keeper = null;
      this.notifyKeeperWaiters();
    });
    socket.on('error', (error) => {
      this.log(uiText("[{0}] 保活连接错误: {1}（稍后重试）", { 0: this.name, 1: error.message }), 'warn');
      if (this.keeper === socket) this.dropKeeper(socket);
      else this.notifyKeeperWaiters();
    });
  }

  private async openKeeper(gen: number): Promise<net.Socket | null> {
    if (!this.isActive(gen)) return null;
    let keeperIp: string;
    try { keeperIp = await resolveIpv4(this.engine.keeper.host); } catch (error) { this.log(uiText("[{0}] 保活目标地址解析失败: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn'); return null; }
    if (!this.isActive(gen)) return null;
    const localAddress = await localAddressForDestination(keeperIp, this.engine.keeper.port);
    if (!this.isActive(gen)) return null;
    return await new Promise((resolve) => {
      let settled = false;
      const socket = net.createConnection({ host: keeperIp, port: this.engine.keeper.port, localAddress, localPort: this.localPort });
      socket.setNoDelay(true);
      let timer: NodeJS.Timeout;
      const fail = (message: string) => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (this.keeperConnecting === socket) this.keeperConnecting = null;
        if (this.isActive(gen)) this.log(`[${this.name}] ${message}`, 'warn');
        try { socket.removeAllListeners(); socket.on('error', () => undefined); socket.destroy(); } catch { /* ignore */ }
        resolve(null);
      };
      timer = setTimeout(() => fail(uiText("保活连接建立超时，稍后重试")), 8000);
      this.keeperConnecting = socket;
      socket.once('error', (error) => fail(uiText("保活连接错误: {0}（稍后重试）", { 0: error.message })));
      socket.once('close', () => { if (!settled) fail(uiText("保活连接在建立前关闭，稍后重试")); });
      socket.once('connect', () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (this.keeperConnecting === socket) this.keeperConnecting = null;
        socket.removeAllListeners('error'); socket.removeAllListeners('close');
        if (!this.isActive(gen)) { try { socket.on('error', () => undefined); socket.destroy(); } catch { /* ignore */ } resolve(null); return; }
        this.attachKeeper(socket);
        resolve(socket);
      });
    });
  }

  private async pingKeeper(gen: number): Promise<string | null> {
    let socket = this.keeper;
    if (!socket || socket.destroyed || !socket.writable) {
      if (socket) this.dropKeeper(socket);
      socket = await this.openKeeper(gen);
      if (!socket) return uiText("无法建立或恢复 HTTP 保活连接");
    }
    if (!this.isActive(gen)) return null;
    const expected = this.keeperResponses + 1;
    const waiting = this.waitForKeeperResponse(socket, expected, 5000);
    try { socket.write(`HEAD / HTTP/1.1\r\nHost: ${this.engine.keeper.host}\r\nConnection: keep-alive\r\nUser-Agent: NAThelper\r\n\r\n`); }
    catch (error) { this.dropKeeper(socket); return uiText("写入 HTTP 保活请求失败: {0}", { 0: error instanceof Error ? error.message : String(error) }); }
    const ok = await waiting;
    if (!ok) {
      const disconnected = this.keeper !== socket;
      this.dropKeeper(socket);
      return disconnected ? uiText("HTTP 保活连接已断开或出错") : uiText("HTTP 保活请求超时（无响应）");
    }
    return null;
  }

  private handleInbound(gen: number, server: net.Server, socket: net.Socket): void {
    if (!this.isActive(gen) || this.server !== server) { socket.destroy(); return; }
    socket.on('error', () => undefined);
    const peerIp = normalizePeerIp(socket.remoteAddress);
    const peerPort = socket.remotePort ?? 0;
    if (!peerIp) { socket.destroy(); return; }
    const now = this.engine.now();
    const peerText = `${peerIp}:${peerPort}`;
    const reset = () => { try { socket.resetAndDestroy(); } catch { socket.destroy(); } };
    if (this.engine.blacklist.match(peerIp, this.id)) {
      this.blackRejected++;
      if (this.lastBlackLogAt === 0 || now - this.lastBlackLogAt >= 5000) {
        this.log(uiText("[{0}] TCP 入站 {1} 命中黑名单，已回复 RST（累计 {2} 次）", { 0: this.name, 1: peerText, 2: this.blackRejected }), 'warn');
        this.lastBlackLogAt = now;
      }
      reset(); return;
    }
    if (this.btGuard && this.engine.btGuardWouldReject(this, peerIp)) {
      this.engine.banForBt(peerIp, this.id, uiText("已有连接又连入一条新连接"));
      this.log(uiText("[{0}] TCP 入站 {1} 触发 BT 反吸血，已回复 RST", { 0: this.name, 1: peerText }), 'warn');
      reset(); return;
    }
    socket.setNoDelay(true);
    socket.pause();
    const conn: TcpConnection = {
      id: this.nextConnectionId++, client: socket, backend: null, peerIp, peerPort, peerText,
      startedAt: now, lastActive: now, bytesIn: 0, bytesOut: 0, closing: false, connectTimer: null,
    };
    this.connections.set(conn.id, conn);
    socket.on('error', (error) => { if (!conn.closing) this.log(uiText("[{0}] TCP 对端连接错误: {1}", { 0: this.name, 1: error.message }), 'warn'); this.finishConnection(conn); });
    socket.once('close', () => { if (this.connections.has(conn.id)) this.finishConnection(conn); });
    if (this.connections.size < 20 || this.connections.size % 10 === 0) {
      this.log(uiText("[{0}] TCP 入站连接 {1}（当前 {2} 条）", { 0: this.name, 1: peerText, 2: this.connections.size }));
    }
    void this.connectBackend(gen, conn);
  }

  private async connectBackend(gen: number, conn: TcpConnection): Promise<void> {
    const backend = net.createConnection({ host: this.backendIp, port: this.backendPort });
    conn.backend = backend;
    backend.setNoDelay(true);
    backend.pause();
    conn.connectTimer = setTimeout(() => { if (!conn.closing && !backend.destroyed) backend.destroy(new Error(uiText("连接本地服务超时"))); }, 5000);
    backend.on('error', (error) => {
      if (conn.closing) return;
      this.log(uiText("[{0}] TCP 连接本地服务 {1}:{2} 失败: {3}", { 0: this.name, 1: this.backendHost, 2: this.backendPort, 3: error.message }), 'warn');
      this.finishConnection(conn);
    });
    backend.once('connect', () => {
      if (conn.connectTimer) { clearTimeout(conn.connectTimer); conn.connectTimer = null; }
      if (!this.isActive(gen) || conn.closing || !this.connections.has(conn.id) || !this.server) { backend.destroy(); return; }
      if (this.proxyProtocol) {
        try {
          const parsed = parseEndpoint(this.publicAddress);
          const localIp = parsed?.address ?? '127.0.0.1';
          const localPort = parsed?.port ?? this.localPort;
          backend.write(buildProxyHeader(this.proxyV1, conn.peerIp, conn.peerPort, localIp, localPort));
        } catch (error) {
          this.log(uiText("[{0}] 生成 PROXY 协议头失败，本条连接按不带头发送: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn');
        }
      }
      this.attachRelay(gen, conn);
      conn.client.resume(); backend.resume();
    });
    backend.once('close', () => { if (this.connections.has(conn.id)) this.finishConnection(conn); });
  }

  private attachRelay(gen: number, conn: TcpConnection): void {
    const backend = conn.backend; if (!backend) return;
    conn.client.on('data', (chunk: Buffer) => {
      if (!this.isActive(gen) || conn.closing) return;
      conn.bytesIn += chunk.length; this.bytesIn += chunk.length; this.packetsIn++; conn.lastActive = this.engine.now();
      if (!backend.write(chunk)) conn.client.pause();
    });
    backend.on('data', (chunk: Buffer) => {
      if (!this.isActive(gen) || conn.closing) return;
      conn.bytesOut += chunk.length; this.bytesOut += chunk.length; this.packetsOut++; conn.lastActive = this.engine.now();
      if (!conn.client.write(chunk)) backend.pause();
    });
    backend.on('drain', () => { if (!conn.closing && this.isActive(gen)) conn.client.resume(); });
    conn.client.on('drain', () => { if (!conn.closing && this.isActive(gen)) backend.resume(); });
    conn.client.on('end', () => { if (!conn.closing) backend.end(); });
    backend.on('end', () => { if (!conn.closing) conn.client.end(); });
  }

  private finishConnection(conn: TcpConnection, abortive = false): void {
    if (conn.closing) return;
    conn.closing = true;
    if (conn.connectTimer) { clearTimeout(conn.connectTimer); conn.connectTimer = null; }
    if (this.connections.get(conn.id) === conn) this.connections.delete(conn.id);
    if (abortive) {
      try { conn.client.resetAndDestroy(); } catch { conn.client.destroy(); }
      if (conn.backend && !conn.backend.destroyed) conn.backend.destroy();
    } else {
      if (!conn.client.destroyed) conn.client.destroy();
      if (conn.backend && !conn.backend.destroyed) conn.backend.destroy();
    }
  }

  public getConnectionViews(): ConnectionView[] {
    return [...this.connections.values()].map((conn) => ({
      id: conn.id, protocol: 'tcp', peer: conn.peerText, startedAt: conn.startedAt, lastActive: conn.lastActive, bytesIn: conn.bytesIn, bytesOut: conn.bytesOut,
    }));
  }

  public getBtPeerIps(): string[] { return [...this.connections.values()].map((conn) => conn.peerIp); }

  public abortConnectionsInRange(lo: number, hi: number): number {
    let killed = 0;
    for (const conn of [...this.connections.values()]) {
      const n = ipv4ToInt(conn.peerIp);
      if (n < lo || n > hi) continue;
      this.finishConnection(conn, true); killed++;
    }
    return killed;
  }

  private runUpnp(gen: number): Promise<void> {
    if (!this.engine.upnp) return Promise.resolve();
    // 同一运行时只保留一个 in-flight 的 UPnP 请求；续约与旧代的请求不能并行。
    if (this.upnpInflight) return this.upnpInflight;
    const controller = new AbortController();
    this.upnpAbort = controller;
    this.upnpInflightSelfDeleted = false;
    const task = this.performUpnp(gen, controller.signal).finally(() => {
      if (this.upnpInflight === task) this.upnpInflight = null;
      if (this.upnpAbort === controller) this.upnpAbort = null;
    });
    this.upnpInflight = task;
    return task;
  }

  private async performUpnp(gen: number, signal: AbortSignal): Promise<void> {
    const upnp = this.engine.upnp;
    if (!upnp) return;
    try {
      const result = await upnp.mapPort(this.protocol, this.localPort, signal);
      if (!this.isActive(gen)) {
        // mapPort 途中已停止/删除/重启：网关可能刚完成 AddPortMapping，必须把这次返回的端口反向删掉。
        await this.deleteUpnpPort(result.externalPort);
        this.upnpInflightSelfDeleted = true;
        return;
      }
      const wasMapped = this.upnpMapped;
      const isPublic = isPublicIpv4(result.externalIp);
      this.upnpMapped = true; this.upnpExtIp = result.externalIp; this.upnpExtPort = result.externalPort; this.upnpIsPublic = isPublic;
      this.upnpExtPortRecorded = result.externalPort;
      this.upnpNextAt = this.engine.now() + this.engine.upnpRenewMs;
      if (!wasMapped) {
        if (isPublic) this.log(uiText("[{0}] UPnP 端口映射已建立并校验通过: 公网 {1}:{2} -> 本地 {3}（租期 3600 秒，自动续约）", { 0: this.name, 1: result.externalIp, 2: result.externalPort, 3: this.localPort }), 'success');
        else {
          this.log(uiText("[{0}] UPnP 端口映射已建立并校验通过: 网关 {1}:{2} -> 本地 {3}（租期 3600 秒，自动续约）", { 0: this.name, 1: result.externalIp, 2: result.externalPort, 3: this.localPort }));
          this.log(uiText("[{0}] 外部仍连不进来时，先检查 Windows 防火墙是否放行本程序：入站规则必须指向实际运行的 exe 路径", { 0: this.name }), 'warn');
        }
      }
      this.engine.refreshPublic(this);
    } catch (error) {
      if (!this.isActive(gen)) return;
      const message = error instanceof Error ? error.message : String(error);
      if (this.upnpMapped) {
        this.log(uiText("[{0}] UPnP 续约失败: {1}（改用 STUN 结果，{2} 秒后重试 UPnP）", { 0: this.name, 1: message, 2: Math.round(this.engine.upnpRetryMs / 1000) }), 'warn');
        this.upnpMapped = false; this.upnpIsPublic = false;
        this.upnpNextAt = this.engine.now() + this.engine.upnpRetryMs;
        this.setStatus('running', uiText("运行中 · UPnP 续约失败，以 STUN 为准"));
        this.engine.refreshPublic(this);
      } else {
        this.log(uiText("[{0}] UPnP 不可用（{1}），改用 STUN 获取公网映射", { 0: this.name, 1: message }), 'warn');
        this.upnpNextAt = this.engine.now() + this.engine.upnpRetryMs * 5;
      }
    }
  }

  private async deleteUpnpPort(externalPort: number): Promise<void> {
    const upnp = this.engine.upnp;
    if (!upnp || !externalPort) return;
    await Promise.race([
      upnp.deletePort(this.protocol, externalPort).catch((error) => {
        this.log(uiText("[{0}] 清理 UPnP 端口 {1} 失败: {2}", { 0: this.name, 1: externalPort, 2: error instanceof Error ? error.message : String(error) }), 'warn');
      }),
      new Promise<void>((resolve) => { const timer = setTimeout(resolve, 4000); timer.unref?.(); }),
    ]);
  }

  public async cleanup(): Promise<void> {
    const gen = this.generation;
    const inflight = this.upnpInflight;
    // 主动 abort 在途 mapPort，避免 stop/shutdown 被 5 秒单请求 + 多步串行拖到被外壳强杀。
    try { this.upnpAbort?.abort(); } catch { /* ignore */ }
    const sniperSession = this.sniperSession; this.sniperSession = null;
    const pendingRun = this.sniperRun; this.sniperRun = null;
    if (sniperSession) sniperSession.stop();
    const pendingHitSocket = this.sniperHitSocket; this.sniperHitSocket = null;
    if (pendingHitSocket && !pendingHitSocket.destroyed) {
      try { pendingHitSocket.removeAllListeners(); pendingHitSocket.on('error', () => undefined); pendingHitSocket.destroy(); } catch { /* ignore */ }
    }
    this.dropKeeper();
    if (this.keeperConnecting) {
      const pending = this.keeperConnecting; this.keeperConnecting = null;
      try { pending.destroy(); } catch { /* ignore */ }
    }
    for (const conn of [...this.connections.values()]) this.finishConnection(conn);
    const server = this.server; this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        let done = false; const finish = () => { if (done) return; done = true; resolve(); };
        const timer = setTimeout(finish, 1500); timer.unref?.();
        try { server.close(() => { clearTimeout(timer); finish(); }); } catch { clearTimeout(timer); finish(); }
      });
    }
    if (pendingRun) {
      await Promise.race([
        pendingRun.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1500); timer.unref?.(); }),
      ]);
    }
    // 等 in-flight 的 mapPort 落地（旧 generation 会自己 deletePort）；再读已经记录的端口，
    // 并用 generation 校验避免旧清理误删新运行刚建立的规则。
    if (inflight) await inflight.catch(() => undefined);
    if (this.generation !== gen) return;
    const extPort = this.upnpExtPortRecorded; this.upnpExtPortRecorded = 0; this.upnpMapped = false;
    const candidatePorts = new Set<number>();
    if (extPort) candidatePorts.add(extPort);
    // 在途 mapPort 被 abort 时结果未返回，upnpExtPortRecorded 还是 0；mapPort 对外端口=本地端口，需补删。
    if (inflight && !this.upnpInflightSelfDeleted) candidatePorts.add(this.localPort);
    for (const port of candidatePorts) {
      if (!port || !this.engine.upnp) continue;
      await Promise.race([
        this.engine.upnp.deletePort(this.protocol, port).catch(() => undefined),
        new Promise<void>((resolve) => { const timer = setTimeout(resolve, 3000); timer.unref?.(); }),
      ]);
    }
  }
}

export { intToIpv4 };
