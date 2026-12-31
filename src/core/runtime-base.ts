/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import type { ConnectionView, LogLevel, MappingView, Protocol } from '../shared/types';
import type { StunEndpoint } from './stun';
import type { Engine } from './engine';
import type { PortSniperProgress } from './portsniper';

export interface MappingRuntimeInit {
  name: string;
  protocol: Protocol;
  localPort: number;
  autoPort: boolean;
  backendHost: string;
  backendPort: number;
  stunHost: string;
  stunPort: number;
  useUpnp: boolean;
  proxyProtocol: boolean;
  proxyV1: boolean;
  btGuard: boolean;
  notifyScript: string;
  usePortSniper?: boolean;
  sniperExternalPort?: number;
}

export abstract class MappingRuntime {
  /** 串行生命周期：starting/running/stopping/stopped/deleted。stopping 期间 start() 会被拒绝。 */
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'deleted' = 'stopped';
  readonly id: number;
  readonly name: string;
  readonly protocol: Protocol;
  readonly autoPort: boolean;
  readonly backendHost: string;
  readonly backendPort: number;
  readonly stunHost: string;
  readonly stunPort: number;
  readonly useUpnp: boolean;
  readonly proxyProtocol: boolean;
  readonly proxyV1: boolean;
  localPort: number;
  btGuard: boolean;
  notifyScript: string;
  readonly usePortSniper: boolean;
  readonly sniperExternalPort: number;
  sniperState = '';
  sniperDetail = '';
  sniperAttempts = 0;
  sniperRounds = 0;

  generation = 0;
  startTime = 0;
  status = uiText("已停止");
  statusKind: MappingView['statusKind'] = 'idle';
  stunEndpoint: StunEndpoint | null = null;
  publicAddress = '';
  mappingReady = false;
  upnpMapped = false;
  upnpExtIp = '';
  upnpExtPort = 0;
  upnpIsPublic = false;
  lastKeepalive: number | null = null;
  bytesIn = 0;
  bytesOut = 0;
  packetsIn = 0;
  packetsOut = 0;
  stunOkCount = 0;
  stunFailCount = 0;
  lastNotifiedPort = 0;
  lastNotifyAt: number | null = null;
  notifyLastResult = '';

  protected tickTimer: NodeJS.Timeout | null = null;
  protected tickBusy = false;
  private haltPromise: Promise<void> | null = null;
  private deleted = false;

  /** running 由 state 派生（starting 也算活动）。旧的 stop 收尾不会把它写回，只有状态机可以改。 */
  get running(): boolean { return this.state === 'starting' || this.state === 'running'; }

  constructor(protected readonly engine: Engine, id: number, config: MappingRuntimeInit) {
    this.id = id; this.name = config.name; this.protocol = config.protocol; this.localPort = config.localPort;
    this.autoPort = config.autoPort; this.backendHost = config.backendHost; this.backendPort = config.backendPort;
    this.stunHost = config.stunHost; this.stunPort = config.stunPort; this.useUpnp = config.useUpnp;
    this.proxyProtocol = config.proxyProtocol; this.proxyV1 = config.proxyV1; this.btGuard = config.btGuard;
    this.notifyScript = config.notifyScript;
    this.usePortSniper = config.usePortSniper === true; this.sniperExternalPort = config.sniperExternalPort ?? 0;
  }

  protected resetForRun(): void {
    const now = this.engine.now();
    this.startTime = now; this.stunEndpoint = null; this.publicAddress = ''; this.mappingReady = false;
    this.upnpMapped = false; this.upnpExtIp = ''; this.upnpExtPort = 0; this.upnpIsPublic = false;
    this.lastKeepalive = null; this.bytesIn = 0; this.bytesOut = 0; this.packetsIn = 0; this.packetsOut = 0;
    this.stunOkCount = 0; this.stunFailCount = 0; this.lastNotifiedPort = 0; this.lastNotifyAt = null; this.notifyLastResult = '';
    this.sniperState = ''; this.sniperDetail = ''; this.sniperAttempts = 0; this.sniperRounds = 0;
  }

  protected applySniperProgress(progress: PortSniperProgress): void {
    this.sniperState = progress.phase; this.sniperAttempts = progress.attempts; this.sniperRounds = progress.round;
    this.sniperDetail = progress.lastError || progress.message || '';
  }

  public start(): boolean {
    // stopping 时拒绝（不排队）：必须等旧清理完全结束、state 回到 stopped 才允许新运行。
    if (this.state !== 'stopped' || this.deleted) return false;
    this.state = 'starting';
    const gen = ++this.generation;
    this.resetForRun();
    this.setStatus('starting', uiText("启动中…"));
    void this.launch(gen);
    return true;
  }

  private async launch(gen: number): Promise<void> {
    try {
      await this.begin(gen);
      if (this.generation !== gen || this.state !== 'starting') return;
      this.state = 'running';
      this.tickTimer = setInterval(() => { void this.tick(gen); }, this.engine.tickMs);
      this.tickTimer.unref?.();
      void this.tick(gen);
    } catch (error) {
      if (this.generation !== gen || this.state !== 'starting') return;
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus('error', uiText("错误: {0}", { 0: message }));
      this.log(`[${this.name}] ${message}`, 'error');
      // 走同一条 stop 路径：停止 accepted 的启动、清理半成品，并保持 generation 校验。
      await this.halt(false);
      if (this.generation === gen + 1 && (this.state as string) === 'stopped' && !this.deleted) this.setStatus('error', uiText("错误: {0}", { 0: message }));
    }
  }

  public async stop(): Promise<void> {
    await this.halt(false);
  }

  /** 删除：先标记 deleted（拒绝并发 start），再等待/执行清理。Map 的移除由 Engine 同步完成。 */
  public async destroy(): Promise<void> {
    this.deleted = true;
    if (this.state === 'deleted') return;
    if (this.state === 'stopped') { this.state = 'deleted'; return; }
    await this.halt(true);
    this.state = 'deleted';
  }

  private halt(markDeleted: boolean): Promise<void> {
    if (markDeleted) this.deleted = true;
    if (this.haltPromise) return this.haltPromise.then(() => { if (this.deleted) this.state = 'deleted'; });
    if (this.state === 'deleted') return Promise.resolve();
    if (this.state === 'stopped') { if (this.deleted) this.state = 'deleted'; return Promise.resolve(); }
    const wasRunning = this.running;
    const gen = this.generation;
    this.state = 'stopping';
    this.generation++; // 让旧的 begin/tick/keepalive 回调立刻失效
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    const task = (async () => {
      try { await this.cleanup(); } catch (error) { this.log(uiText("[{0}] 停止清理失败: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn'); }
      // 只有这轮 stop 仍然有效时才收尾；旧 stop 的尾部绝不能覆盖后来新运行的状态。
      if (this.generation !== gen + 1 || this.state !== 'stopping') return;
      this.mappingReady = false; this.stunEndpoint = null; this.upnpMapped = false;
      this.upnpExtIp = ''; this.upnpExtPort = 0; this.upnpIsPublic = false;
      this.setStatus('idle', uiText("已停止"));
      this.sniperState = ''; this.sniperDetail = ''; this.sniperAttempts = 0; this.sniperRounds = 0;
      this.state = this.deleted ? 'deleted' : 'stopped';
      if (wasRunning) this.log(uiText("[{0}] {1} 映射已停止", { 0: this.name, 1: this.protocol.toUpperCase() }));
    })();
    const wrapped = task.finally(() => { if (this.haltPromise === wrapped) this.haltPromise = null; });
    this.haltPromise = wrapped;
    return wrapped;
  }

  protected isActive(gen: number): boolean {
    return this.generation === gen && (this.state === 'starting' || this.state === 'running');
  }

  protected setStatus(kind: MappingView['statusKind'], text: string): void { this.statusKind = kind; this.status = text; }
  protected log(text: string, level: LogLevel = 'info'): void { this.engine.log(text, level); }

  public view(): MappingView {
    return {
      id: this.id, name: this.name, protocol: this.protocol, localPort: this.localPort,
      backendHost: this.backendHost, backendPort: this.backendPort, stunHost: this.stunHost, stunPort: this.stunPort,
      autoPort: this.autoPort, useUpnp: this.useUpnp, proxyProtocol: this.proxyProtocol, proxyV1: this.proxyV1,
      btGuard: this.btGuard, notifyScript: this.notifyScript, status: this.status, statusKind: this.statusKind,
      usePortSniper: this.usePortSniper, sniperExternalPort: this.sniperExternalPort,
      sniperState: this.sniperState, sniperDetail: this.sniperDetail, sniperAttempts: this.sniperAttempts, sniperRounds: this.sniperRounds,
      publicAddress: this.publicAddress, mappingReady: this.mappingReady, upnpMapped: this.upnpMapped,
      lastKeepalive: this.lastKeepalive, startTime: this.startTime, bytesIn: this.bytesIn, bytesOut: this.bytesOut,
      packetsIn: this.packetsIn, packetsOut: this.packetsOut, connectionCount: this.getConnectionViews().length,
      lastNotifiedPort: this.lastNotifiedPort, lastNotifyAt: this.lastNotifyAt, notifyLastResult: this.notifyLastResult,
    };
  }

  protected abstract begin(gen: number): Promise<void>;
  protected abstract tick(gen: number): Promise<void>;
  public abstract cleanup(): Promise<void>;
  public abstract getConnectionViews(): ConnectionView[];
  public getBtPeerIps(): string[] { return []; }
  public abortConnectionsInRange(_lo: number, _hi: number): number { return 0; }
}
