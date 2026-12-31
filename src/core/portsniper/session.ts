/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../../shared/i18n';
import dgram from 'node:dgram';
import net from 'node:net';
import type { LogLevel, Protocol } from '../../shared/types';
import { buildStunRequest, localAddressForDestination, parseStunResponse, queryUdpStunOnSocket, resolveIpv4, type StunEndpoint } from '../stun';
import { LocalPortPool } from './port-pool';
import { resolveSniperTuning, SNIPER_BLOCK_SIZE, SNIPER_WINDOW_SIZE, sniperBlockStart, sniperWindowStart, type PortSniperHit, type PortSniperProgress, type PortSniperSessionOptions, type SniperPhase } from './types';

class SniperStoppedError extends Error { constructor() { super(uiText("PortSniper 已停止")); } }
class LocalBindError extends Error {
  constructor(public readonly port: number, cause: unknown) { super(uiText("本地端口 {0} 绑定失败: {1}", { 0: port, 1: cause instanceof Error ? cause.message : String(cause) })); }
}

interface ProbeSuccess { socket: dgram.Socket | net.Socket; localPort: number; endpoint: StunEndpoint; rttMs: number; }
interface BatchOutcome { successes: ProbeSuccess[]; attempted: number; lastError: string; }

/**
 * 单目标 PortSniper 会话（从 Python 版的多目标线程/事件引擎改写为 TypeScript async 状态机）。
 * 只负责探测当前分配窗口、并发狙击目标外部端口、命中后交还持有 NAT 映射的 socket。
 * NAThelper 映射运行时随后负责转发、HTTP keeper、UPnP 之外的既有生命周期与清理。
 */
export class PortSniperSession {
  private readonly tuning;
  private readonly proto: Protocol;
  private readonly target: number;
  private readonly now = Date.now.bind(Date);
  private stopped = false;
  private waitCancels = new Set<() => void>();
  private live = new Map<object, () => void>();
  private stunIp = '';
  private sourceAddress = '';
  private phase: SniperPhase = 'idle';
  private attempts = 0;
  private round = 1;
  private progress: PortSniperProgress = { phase: 'idle', attempts: 0, round: 1 };
  private lastEmitAt = 0;
  private lastLogAt = 0;
  private lastLogAttempts = 0;
  private lastFailureLogAt = 0;
  private startedAt = 0;
  private lastError = '';

  constructor(private readonly options: PortSniperSessionOptions) {
    this.proto = options.protocol;
    this.target = Math.trunc(options.targetExternalPort);
    if (!(1024 <= this.target && this.target <= 65535)) throw new Error(uiText("PortSniper 外部端口必须在 1024–65535 之间"));
    if (!options.stunHost || !options.stunHost.trim()) throw new Error(uiText("PortSniper 需要 STUN 服务器"));
    this.tuning = resolveSniperTuning(options.tuning);
  }

  /** 取消等待、关闭在途探测 socket；run() 会以 null 正常收敛（然后由映射运行时统一清理）。 */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const cancel of [...this.waitCancels]) cancel();
    this.waitCancels.clear();
    for (const close of [...this.live.values()]) { try { close(); } catch { /* ignore */ } }
    this.live.clear();
    if (this.phase !== 'locked' && this.phase !== 'error') this.setPhase('stopped', uiText("已停止"), true);
  }

  get isStopped(): boolean { return this.stopped; }

  private log(level: LogLevel, message: string): void { this.options.log(message, level); }

  private setPhase(phase: SniperPhase, message: string, force = false): void {
    this.phase = phase; this.progress.phase = phase; this.progress.message = message;
    this.emit(force);
  }

  private emit(force = false): void {
    const now = this.now();
    if (!force && now - this.lastEmitAt < 80) return;
    this.lastEmitAt = now;
    this.progress.attempts = this.attempts; this.progress.round = this.round; this.progress.lastError = this.lastError || undefined;
    try { this.options.onProgress?.({ ...this.progress }); } catch { /* UI 回调失败不影响探测 */ }
  }

  private wait(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); this.waitCancels.delete(cancel); resolve(); };
      const cancel = () => finish();
      const timer = setTimeout(finish, Math.max(0, ms));
      this.waitCancels.add(cancel);
    });
  }

  private async bindUdp(port: number): Promise<dgram.Socket> {
    let socket: dgram.Socket | null = null;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      const s = socket;
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        s.once('error', onError);
        s.bind({ port, address: '0.0.0.0', exclusive: true }, () => { s.off('error', onError); resolve(); });
      });
    } catch (error) {
      try { socket?.close(); } catch { /* ignore */ }
      throw new LocalBindError(port, error);
    }
    const s = socket;
    // 绑定完成后持续订阅 error，避免 socket 错误变成未捕获异常；超时由 STUN 等待器负责。
    s.on('error', () => undefined);
    this.live.set(s, () => { try { s.close(); } catch { /* ignore */ } });
    return s;
  }

  private async probeUdp(port: number): Promise<ProbeSuccess> {
    const socket = await this.bindUdp(port);
    const started = this.now(); let lastError: unknown = null;
    try {
      for (let attempt = 0; attempt < this.tuning.probeRetries; attempt++) {
        if (this.stopped) throw new SniperStoppedError();
        try {
          const endpoint = await queryUdpStunOnSocket(socket, this.stunIp, this.options.stunPort, this.tuning.probeTimeoutMs);
          if (this.stopped) throw new SniperStoppedError();
          return { socket, localPort: port, endpoint, rttMs: this.now() - started };
        } catch (error) { lastError = error; if (this.stopped) throw new SniperStoppedError(); }
      }
      throw lastError instanceof Error ? lastError : new Error(uiText("UDP STUN 请求失败"));
    } catch (error) {
      this.live.delete(socket);
      try { socket.removeAllListeners(); socket.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  private probeTcp(port: number): Promise<ProbeSuccess> {
    return new Promise<ProbeSuccess>((resolve, reject) => {
      let socket: net.Socket;
      try {
        socket = net.createConnection({ host: this.stunIp, port: this.options.stunPort, localPort: port, localAddress: this.sourceAddress, family: 4 });
      } catch (error) { reject(new LocalBindError(port, error)); return; }
      socket.setNoDelay(true);
      this.live.set(socket, () => { try { if (!socket.destroyed) socket.resetAndDestroy(); } catch { /* ignore */ } });
      const { packet, transactionId } = buildStunRequest();
      const started = this.now();
      let settled = false; let buffer = Buffer.alloc(0); let timer: NodeJS.Timeout;
      const remove = () => {
        clearTimeout(timer);
        socket.removeListener('connect', onConnect); socket.removeListener('data', onData);
        socket.removeListener('error', onError); socket.removeListener('close', onClose);
      };
      const fail = (error: Error) => {
        if (settled) return; settled = true; remove();
        this.live.delete(socket);
        try { socket.removeAllListeners(); socket.on('error', () => undefined); if (!socket.destroyed) socket.resetAndDestroy(); } catch { /* ignore */ }
        const code = (error as NodeJS.ErrnoException).code;
        const bindCodes = new Set(['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL', 'EPERM']);
        reject(code && bindCodes.has(code) ? new LocalBindError(port, error) : error);
      };
      const onError = (error: Error) => fail(error);
      const onClose = () => fail(new Error(uiText("TCP STUN 连接在响应前关闭")));
      const onConnect = () => { try { socket.write(packet); } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); } };
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 20) return;
        const length = buffer.readUInt16BE(2);
        if (length > 4096) { fail(new Error(uiText("TCP STUN 响应长度异常"))); return; }
        if (buffer.length < 20 + length) return;
        try {
          const endpoint = parseStunResponse(buffer.subarray(0, 20 + length), transactionId);
          if (settled) return;
          if (this.stopped) { fail(new SniperStoppedError()); return; }
          settled = true; remove();
          // 保留这一个 error 监听器，之后会把活 socket 交给映射运行时（或由 stop() 关闭）。
          socket.on('error', () => undefined);
          resolve({ socket, localPort: port, endpoint, rttMs: this.now() - started });
        } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
      };
      timer = setTimeout(() => fail(new Error(uiText("TCP STUN 查询超时"))), this.tuning.tcpTimeoutMs);
      socket.once('connect', onConnect);
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  private closeProbe(probe: ProbeSuccess, rst = true): void {
    const socket = probe.socket;
    this.live.delete(socket);
    if (socket instanceof net.Socket) {
      try {
        socket.removeAllListeners(); socket.on('error', () => undefined);
        if (!socket.destroyed) { if (rst) socket.resetAndDestroy(); else socket.destroy(); }
      } catch { /* ignore */ }
    } else {
      try { socket.removeAllListeners(); socket.close(); } catch { /* ignore */ }
    }
  }

  private closeAll(probes: ProbeSuccess[], except?: ProbeSuccess): void {
    for (const probe of probes) if (probe !== except) this.closeProbe(probe, true);
  }

  private async probeBatch(pool: LocalPortPool, count: number): Promise<BatchOutcome> {
    const ports: number[] = [];
    for (let i = 0; i < count; i++) {
      const got = pool.acquire();
      if (got.port === null) {
        if (ports.length === 0) {
          if (got.waitMs <= 0) throw new Error(uiText("本地端口范围 {0}–{1} 全部不可用（被系统保留/占用）", { 0: pool.start, 1: pool.end }));
          await this.wait(got.waitMs);
        }
        break;
      }
      ports.push(got.port);
    }
    if (ports.length === 0 || this.stopped) return { successes: [], attempted: 0, lastError: '' };
    const results = await Promise.all(ports.map(async (port): Promise<{ ok: true; probe: ProbeSuccess } | { ok: false; port: number; error: unknown }> => {
      try {
        const probe = this.proto === 'udp' ? await this.probeUdp(port) : await this.probeTcp(port);
        return { ok: true, probe };
      } catch (error) { return { ok: false, port, error }; }
    }));
    const successes: ProbeSuccess[] = []; let attempted = 0; let lastError = '';
    for (const result of results) {
      if (result.ok) { attempted++; successes.push(result.probe); continue; }
      if (result.error instanceof LocalBindError) { pool.block(result.port); continue; }
      if (result.error instanceof SniperStoppedError || this.stopped) continue;
      attempted++;
      lastError = result.error instanceof Error ? result.error.message : String(result.error);
    }
    if (successes.length > 0) successes.sort((a, b) => a.endpoint.port - b.endpoint.port);
    return { successes, attempted, lastError };
  }

  private closeWinningSiblings(outcome: BatchOutcome, winner: ProbeSuccess): void {
    for (const probe of outcome.successes) if (probe !== winner) this.closeProbe(probe, true);
  }

  private async hit(probe: ProbeSuccess, outcome: BatchOutcome): Promise<PortSniperHit> {
    this.closeWinningSiblings(outcome, probe);
    this.live.delete(probe.socket);   // 所有权交给映射运行时；stop() 不再关闭这个 socket
    const hit: PortSniperHit = {
      protocol: this.proto, targetExternalPort: this.target, localPort: probe.localPort, endpoint: probe.endpoint, rttMs: probe.rttMs,
      udpSocket: probe.socket instanceof net.Socket ? null : probe.socket,
      tcpSocket: probe.socket instanceof net.Socket ? probe.socket : null,
    };
    this.phase = 'locked';
    this.progress = { ...this.progress, phase: 'locked', attempts: this.attempts, round: this.round, publicIp: probe.endpoint.address, extPort: probe.endpoint.port, localPort: probe.localPort, lastError: undefined, message: uiText("已锁定 {0}:{1} ← 本地端口 {2}", { 0: probe.endpoint.address, 1: this.target, 2: probe.localPort }) };
    this.emit(true);
    this.log('success', uiText("命中并锁定：{0} 外部 {1}:{2} ← 本地端口 {3}（尝试 {4} 次，用时 {5}s）", { 0: this.proto.toUpperCase(), 1: probe.endpoint.address, 2: this.target, 3: probe.localPort, 4: this.attempts, 5: ((this.now() - this.startedAt) / 1000).toFixed(1) }));
    return hit;
  }

  private noteFailure(message: string): void {
    this.lastError = message || uiText("STUN 无响应");
    const now = this.now();
    if (now - this.lastFailureLogAt >= 5000) {
      this.lastFailureLogAt = now;
      this.log('warn', uiText("{0} STUN 探测失败：{1}；继续重试", { 0: this.proto.toUpperCase(), 1: this.lastError }));
    }
  }

  /** 运行至命中/停止/致命错误。返回 null 表示调用方 stop() 后正常取消。 */
  async run(): Promise<PortSniperHit | null> {
    this.startedAt = this.now();
    this.log('info', uiText("启动：{0} 目标外部端口 {1}，STUN {2}:{3}，本地端口 {4}–{5}，并发 {6}", { 0: this.proto.toUpperCase(), 1: this.target, 2: this.options.stunHost, 3: this.options.stunPort, 4: this.tuning.localPortStart, 5: this.tuning.localPortEnd, 6: this.tuning.batchSize }));
    this.setPhase('probing', uiText("正在探测 {0} 当前分配窗口…", { 0: this.proto.toUpperCase() }), true);
    try {
      this.stunIp = await resolveIpv4(this.options.stunHost);
      if (this.stopped) return null;
      if (this.proto === 'tcp') { this.sourceAddress = await localAddressForDestination(this.stunIp, this.options.stunPort); if (this.stopped) return null; }
      const pool = new LocalPortPool(this.tuning.localPortStart, this.tuning.localPortEnd, this.proto === 'udp' ? this.tuning.udpCooldownMs : this.tuning.tcpCooldownMs, this.tuning.randomizeLocalStart, this.now);
      for (const port of this.options.excludedLocalPorts ?? []) pool.block(port);

      let windowStart: number | undefined;
      let retryAt = 0; let roundProbes = 0;
      const targetWindow = sniperWindowStart(this.target);
      const targetBlock = sniperBlockStart(this.target);

      while (!this.stopped) {
        if (windowStart === undefined) {
          this.setPhase('probing', uiText("正在探测 {0} 当前分配窗口…", { 0: this.proto.toUpperCase() }));
          const outcome = await this.probeBatch(pool, 1);
          if (this.stopped) { this.closeAll(outcome.successes); return null; }
          this.attempts += outcome.attempted;
          if (outcome.successes.length === 0) {
            if (outcome.attempted > 0) this.noteFailure(outcome.lastError);
            await this.wait(500); continue;
          }
          const probe = outcome.successes[0];
          windowStart = sniperWindowStart(probe.endpoint.port);
          this.progress.windowStart = windowStart; this.progress.windowEnd = windowStart + SNIPER_WINDOW_SIZE - 1;
          this.progress.blockStart = sniperBlockStart(probe.endpoint.port); this.progress.blockEnd = this.progress.blockStart + SNIPER_BLOCK_SIZE - 1;
          this.progress.publicIp = probe.endpoint.address; this.progress.extPort = probe.endpoint.port; this.progress.localPort = probe.localPort;
          this.log('info', uiText("{0} 当前公网出口 {1}:{2}，当前分配块 {3}–{4}，窗口 {5}–{6}；目标外部端口 {7}（目标窗口 {8}–{9}）", { 0: this.proto.toUpperCase(), 1: probe.endpoint.address, 2: probe.endpoint.port, 3: sniperBlockStart(probe.endpoint.port), 4: sniperBlockStart(probe.endpoint.port) + SNIPER_BLOCK_SIZE - 1, 5: windowStart, 6: windowStart + SNIPER_WINDOW_SIZE - 1, 7: this.target, 8: targetWindow, 9: targetWindow + SNIPER_WINDOW_SIZE - 1 }));
          if (probe.endpoint.port === this.target) return this.hit(probe, outcome);
          this.closeProbe(probe, true);
          continue;
        }

        if (windowStart !== targetWindow) {
          const message = uiText("目标窗口 {0}–{1} 不在当前 {2} 窗口 {3}–{4}；当前会话无法分配该端口，等待窗口变化（每 {5}ms 检测；重拨/会话重置后自动开始）", { 0: targetWindow, 1: targetWindow + SNIPER_WINDOW_SIZE - 1, 2: this.proto.toUpperCase(), 3: windowStart, 4: windowStart + SNIPER_WINDOW_SIZE - 1, 5: this.tuning.windowCheckMs });
          if (this.phase !== 'waiting-window') { this.log('warn', message); this.lastError = message; }
          this.setPhase('waiting-window', message);
          if (this.tuning.windowCheckMs > 0) await this.wait(this.tuning.windowCheckMs);
          if (this.stopped) return null;
          const outcome = await this.probeBatch(pool, 1);
          if (this.stopped) { this.closeAll(outcome.successes); return null; }
          this.attempts += outcome.attempted;
          if (outcome.successes.length === 0) { if (outcome.attempted > 0) this.noteFailure(outcome.lastError); continue; }
          const probe = outcome.successes[0];
          if (probe.endpoint.port === this.target) return this.hit(probe, outcome);
          const observed = sniperWindowStart(probe.endpoint.port);
          if (observed !== windowStart) {
            const old = windowStart; windowStart = observed; this.lastError = '';
            this.progress.windowStart = windowStart; this.progress.windowEnd = windowStart + SNIPER_WINDOW_SIZE - 1;
            this.log('warn', uiText("公网分配窗口变化：{0}–{1} → {2}–{3}（游标 {4}，本地端口 {5}）", { 0: old, 1: old + SNIPER_WINDOW_SIZE - 1, 2: windowStart, 3: windowStart + SNIPER_WINDOW_SIZE - 1, 4: probe.endpoint.port, 5: probe.localPort }));
          }
          this.progress.extPort = probe.endpoint.port; this.progress.publicIp = probe.endpoint.address; this.progress.localPort = probe.localPort;
          this.closeProbe(probe, true);
          this.emit(true);
          continue;
        }

        if (this.now() < retryAt) {
          this.setPhase('retry-wait', uiText("第 {0} 轮未命中{1}，等待 {2} 秒后自动重试", { 0: this.round, 1: this.lastError ? '（' + this.lastError + '）' : '', 2: Math.ceil((retryAt - this.now()) / 1000) }));
          await this.wait(retryAt - this.now()); continue;
        }

        this.setPhase('searching', uiText("{0} 打洞搜索中：目标外部端口 {1}，已尝试 {2} 次{3}，当前窗口 {4}–{5}", { 0: this.proto.toUpperCase(), 1: this.target, 2: this.attempts, 3: this.lastError ? '；' + this.lastError : '', 4: windowStart, 5: windowStart + SNIPER_WINDOW_SIZE - 1 }));
        const outcome = await this.probeBatch(pool, this.tuning.batchSize);
        if (this.stopped) { this.closeAll(outcome.successes); return null; }
        this.attempts += outcome.attempted; roundProbes += outcome.attempted;
        if (outcome.successes.length === 0) {
          if (outcome.attempted > 0) this.noteFailure(outcome.lastError);
          await this.wait(Math.min(1000, Math.max(100, this.tuning.probeTimeoutMs))); continue;
        }
        const hitProbe = outcome.successes.find((probe) => probe.endpoint.port === this.target);
        if (hitProbe) return this.hit(hitProbe, outcome);

        let observedWindow = sniperWindowStart(outcome.successes[0].endpoint.port);
        if (outcome.successes.some((probe) => sniperWindowStart(probe.endpoint.port) !== observedWindow)) {
          const counts = new Map<number, number>();
          for (const probe of outcome.successes) { const w = sniperWindowStart(probe.endpoint.port); counts.set(w, (counts.get(w) ?? 0) + 1); }
          observedWindow = [...counts].sort((a, b) => b[1] - a[1])[0][0];
        }
        if (observedWindow !== windowStart) {
          const old = windowStart; windowStart = observedWindow; this.lastError = '';
          this.progress.windowStart = windowStart; this.progress.windowEnd = windowStart + SNIPER_WINDOW_SIZE - 1;
          this.log('warn', uiText("公网分配窗口变化：{0}–{1} → {2}–{3}（游标 {4}）", { 0: old, 1: old + SNIPER_WINDOW_SIZE - 1, 2: windowStart, 3: windowStart + SNIPER_WINDOW_SIZE - 1, 4: outcome.successes[outcome.successes.length - 1].endpoint.port }));
        }
        const lastProbe = outcome.successes[outcome.successes.length - 1];
        this.progress.publicIp = lastProbe.endpoint.address; this.progress.extPort = lastProbe.endpoint.port; this.progress.localPort = lastProbe.localPort;
        this.progress.blockStart = sniperBlockStart(lastProbe.endpoint.port); this.progress.blockEnd = this.progress.blockStart + SNIPER_BLOCK_SIZE - 1;

        const passed = outcome.successes.some((probe) => sniperBlockStart(probe.endpoint.port) === targetBlock && probe.endpoint.port > this.target);
        if (passed) {
          this.lastError = uiText("目标 {0} 已被越过（可能被其他程序占用/跳过），等待下一轮重试", { 0: this.target });
          if (this.now() - this.lastFailureLogAt >= 5000) { this.lastFailureLogAt = this.now(); this.log('warn', `${this.proto.toUpperCase()} ${this.lastError}`); }
        }
        this.closeAll(outcome.successes);
        if (windowStart !== targetWindow) continue;
        if (roundProbes >= this.tuning.roundAttempts) {
          this.round++; roundProbes = 0; retryAt = this.now() + this.tuning.retryIntervalMs;
          this.lastError = this.lastError || uiText("本轮已探测 {0} 次仍未命中", { 0: this.tuning.roundAttempts });
          this.log('warn', uiText("第 {0} 轮未命中（{1}），{2}s 后自动重试", { 0: this.round - 1, 1: this.lastError, 2: (this.tuning.retryIntervalMs / 1000).toFixed(1) }));
          this.emit(true);
          continue;
        }
        if (this.attempts - this.lastLogAttempts >= Math.max(100, this.tuning.batchSize * 20) || this.now() - this.lastLogAt >= 5000) {
          this.lastLogAttempts = this.attempts; this.lastLogAt = this.now();
          this.log('info', uiText("{0} 打洞搜索中：已尝试 {1} 次（第 {2} 轮），当前块 {3}–{4}，游标外部端口 {5}", { 0: this.proto.toUpperCase(), 1: this.attempts, 2: this.round, 3: this.progress.blockStart, 4: this.progress.blockEnd, 5: lastProbe.endpoint.port }));
        }
        this.emit();
      }
      return null;
    } catch (error) {
      if (this.stopped || error instanceof SniperStoppedError) return null;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.phase = 'error'; this.progress.phase = 'error'; this.progress.lastError = this.lastError; this.progress.message = this.lastError; this.emit(true);
      throw error;
    }
  }
}
