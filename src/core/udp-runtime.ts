/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import dgram from 'node:dgram';
import { randomInt } from 'node:crypto';
import { MAX_UDP_SESSIONS } from '../shared/constants';
import type { ConnectionView } from '../shared/types';
import { isLoopbackHost, isValidIpv4 } from '../shared/validation';
import { MappingRuntime, type MappingRuntimeInit } from './runtime-base';
import { queryUdpStunOnSocket, resolveIpv4 } from './stun';
import { isPublicIpv4 } from '../shared/validation';
import type { Engine } from './engine';
import { PortSniperSession, type PortSniperHit, type PortSniperProgress } from './portsniper';

interface UdpSession {
  id: number; key: string; socket: dgram.Socket; clientAddress: string; clientPort: number;
  startedAt: number; lastActive: number; bytesIn: number; bytesOut: number; closed: boolean;
}

export class UdpRuntime extends MappingRuntime {
  private socket: dgram.Socket | null = null;
  private stunIp = '';
  private backendIp = '';
  private sessions = new Map<string, UdpSession>();
  private nextSessionId = 1;
  private nextKeepaliveAt = 0;
  private upnpNextAt = 0;
  private haveMapping = false;
  private lastStunResponseAt = 0;
  private lastWarningAt = 0;
  private lastBlackLogAt = 0;
  private lastRejectLogAt = 0;
  private sessionLogs = 0;
  private blackDropped = 0;
  private upnpExtPortRecorded = 0;
  private upnpInflight: Promise<void> | null = null;
  private upnpAbort: AbortController | null = null;
  private upnpInflightSelfDeleted = false;
  private sniperSession: PortSniperSession | null = null;
  private sniperRun: Promise<PortSniperHit | null> | null = null;
  private sniperKeepaliveFailures = 0;

  constructor(engine: Engine, id: number, config: MappingRuntimeInit) { super(engine, id, config); }

  protected async begin(gen: number): Promise<void> {
    this.log(uiText("[{0}] 启动 UDP 映射，STUN={1}:{2}，服务={3}:{4}{5}", { 0: this.name, 1: this.stunHost, 2: this.stunPort, 3: this.backendHost, 4: this.backendPort, 5: this.usePortSniper ? uiText("，PortSniper 外部端口 {0}", { 0: this.sniperExternalPort }) : '' }));
    try { this.stunIp = await resolveIpv4(this.stunHost); } catch (error) { throw new Error(uiText("STUN 服务器解析失败: {0}", { 0: error instanceof Error ? error.message : String(error) })); }
    if (!this.isActive(gen)) return;
    try { this.backendIp = await resolveIpv4(this.backendHost); } catch (error) { throw new Error(uiText("服务地址解析失败: {0}", { 0: error instanceof Error ? error.message : String(error) })); }
    if (!this.isActive(gen)) return;
    if (this.usePortSniper) { await this.beginSniper(gen); return; }
    if (!this.autoPort && this.localPort === this.backendPort && isLoopbackHost(this.backendHost)) {
      throw new Error(uiText("本地端口不能与本地服务端口相同（会形成回环）"));
    }
    await this.bindSocket(gen);
    if (!this.isActive(gen)) return;
    this.nextKeepaliveAt = 0; this.upnpNextAt = 0; this.haveMapping = false; this.lastStunResponseAt = 0;
    this.log(uiText("[{0}] UDP 已绑定本地端口 {1}", { 0: this.name, 1: this.localPort }));
    this.setStatus('waiting', uiText("UDP 已绑定 {0}，正在获取公网映射…", { 0: this.localPort }));
  }

  private createSniperSession(gen: number): PortSniperSession {
    const excluded = this.engine.reservedLocalPorts('udp', this.id);
    if (isLoopbackHost(this.backendHost)) excluded.push(this.backendPort);
    return new PortSniperSession({
      protocol: 'udp', targetExternalPort: this.sniperExternalPort, stunHost: this.stunHost, stunPort: this.stunPort,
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

  private closeSniperHit(hit: PortSniperHit): void {
    const socket = hit.udpSocket; if (!socket) return; hit.udpSocket = null;
    try { socket.removeAllListeners(); socket.on('error', () => undefined); socket.close(); } catch { /* ignore */ }
  }

  /** 接管命中 socket：同 socket 继续做 STUN 保活和 UDP 双向转发，因此外部端口不会因重启映射而改变。 */
  private adoptSniperHit(gen: number, hit: PortSniperHit): boolean {
    const socket = hit.udpSocket; if (!socket) return false;
    hit.udpSocket = null;
    this.socket = socket; this.localPort = hit.localPort;
    socket.on('message', (msg: Buffer, rinfo: dgram.RemoteInfo) => this.onMainMessage(gen, socket, msg, rinfo));
    socket.on('error', (error) => { if (this.isActive(gen)) this.log(uiText("[{0}] UDP socket 错误: {1}", { 0: this.name, 1: error.message }), 'warn'); });
    const now = this.engine.now();
    this.nextKeepaliveAt = now + this.engine.udpKeepaliveMs;
    this.upnpNextAt = Number.POSITIVE_INFINITY;
    this.haveMapping = true; this.lastStunResponseAt = now; this.sniperKeepaliveFailures = 0;
    this.engine.reportStun(this, hit.endpoint);
    if (this.isActive(gen) && this.statusKind !== 'error') this.setStatus('running', uiText("运行中 · PortSniper"));
    this.log(uiText("[{0}] UDP 转发已就绪：本地端口 {1} → {2}:{3}", { 0: this.name, 1: this.localPort, 2: this.backendHost, 3: this.backendPort }));
    return true;
  }

  private async beginSniper(gen: number): Promise<void> {
    this.setStatus('waiting', uiText("PortSniper 正在探测并打洞到外部端口 {0}…", { 0: this.sniperExternalPort }));
    const session = this.createSniperSession(gen);
    this.sniperSession = session;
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
    if (!this.isActive(gen)) { if (hit) this.closeSniperHit(hit); return; }
    if (!hit) throw new Error(uiText("PortSniper 未取得命中结果（已停止）"));
    if (!this.adoptSniperHit(gen, hit)) { this.closeSniperHit(hit); throw new Error(uiText("PortSniper 命中但未返回 UDP socket")); }
    this.log(uiText("[{0}] PortSniper 已锁定并接管 UDP 转发：外部 {1}:{2} ← 本地端口 {3}", { 0: this.name, 1: hit.endpoint.address, 2: hit.targetExternalPort, 3: this.localPort }), 'success');
  }

  /** 保活发现映射变化/连续失败：关闭旧 socket，重新狙击后再次接管（同 UDP socket 保活路径不受影响）。 */
  private async recoverSniper(gen: number): Promise<void> {
    if (!this.isActive(gen) || this.sniperSession) return;
    if (this.socket) { const old = this.socket; this.socket = null; try { old.removeAllListeners(); old.close(); } catch { /* ignore */ } }
    this.mappingReady = false; this.stunEndpoint = null; this.publicAddress = '';
    this.haveMapping = false; this.lastStunResponseAt = 0; this.sniperKeepaliveFailures = 0;
    this.setStatus('waiting', uiText("PortSniper 锁定已丢失，正在重新打洞到外部端口 {0}…", { 0: this.sniperExternalPort }));
    this.log(uiText("[{0}] PortSniper 锁定已丢失，已关闭旧本地端口，开始自动重新打洞", { 0: this.name }), 'warn');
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
    if (!this.isActive(gen)) { if (hit) this.closeSniperHit(hit); return; }
    if (!hit) { this.nextKeepaliveAt = this.engine.now() + this.engine.retryMs; return; }
    if (!this.adoptSniperHit(gen, hit)) { this.closeSniperHit(hit); this.nextKeepaliveAt = this.engine.now() + this.engine.retryMs; return; }
    this.log(uiText("[{0}] PortSniper 已重新锁定：外部 {1}:{2} ← 本地端口 {3}", { 0: this.name, 1: hit.endpoint.address, 2: hit.targetExternalPort, 3: this.localPort }), 'success');
  }

  private async bindSocket(gen: number): Promise<void> {
    const tries = this.autoPort ? 100 : 1;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (!this.isActive(gen)) return;
      const candidate = this.autoPort ? randomInt(1024, 65536) : this.localPort;
      if (this.autoPort && candidate === this.backendPort && isLoopbackHost(this.backendHost)) continue;
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => reject(error);
          socket.once('error', onError);
          socket.bind({ port: candidate, address: '0.0.0.0', exclusive: true }, () => {
            socket.off('error', onError); resolve();
          });
        });
      } catch (error) {
        lastError = error; try { socket.close(); } catch { /* ignore */ }
        if (!this.isActive(gen)) return;
        if (!this.autoPort) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new Error(uiText("绑定 UDP 端口 {0} 失败: {1}", { 0: candidate, 1: msg }));
        }
        continue;
      }
      if (!this.isActive(gen)) { try { socket.close(); } catch { /* ignore */ } return; }
      this.socket = socket; this.localPort = candidate;
      socket.on('message', (msg: Buffer, rinfo: dgram.RemoteInfo) => { this.onMainMessage(gen, socket, msg, rinfo); });
      socket.on('error', (error) => { if (this.isActive(gen)) this.log(uiText("[{0}] UDP socket 错误: {1}", { 0: this.name, 1: error.message }), 'warn'); });
      return;
    }
    if (lastError instanceof Error) throw new Error(uiText("无法找到可用的 UDP 本地端口: {0}", { 0: lastError.message }));
    throw new Error(uiText("无法找到可用的 UDP 本地端口"));
  }

  private onMainMessage(gen: number, socket: dgram.Socket, msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (!this.isActive(gen) || this.socket !== socket) return;
    if (rinfo.address === this.stunIp && rinfo.port === this.stunPort) return; // STUN 响应由独立等待器解析
    if (!isValidIpv4(rinfo.address)) return;
    const now = this.engine.now();
    const key = `${rinfo.address}:${rinfo.port}`;
    let session = this.sessions.get(key);
    let created = false;
    if (!session) {
      const hit = this.engine.blacklist.match(rinfo.address, this.id);
      if (hit) {
        this.blackDropped++;
        if (this.lastBlackLogAt === 0 || now - this.lastBlackLogAt >= 30000) {
          this.log(uiText("[{0}] UDP 来自 {1} 的数据命中黑名单，已丢弃（累计 {2} 次）", { 0: this.name, 1: key, 2: this.blackDropped }), 'warn');
          this.lastBlackLogAt = now;
        }
        return;
      }
      if (this.sessions.size >= MAX_UDP_SESSIONS) {
        let oldest: UdpSession | null = null;
        for (const candidate of this.sessions.values()) { if (!oldest || candidate.lastActive < oldest.lastActive) oldest = candidate; }
        if (!oldest || now - oldest.lastActive < 30000) {
          if (this.lastRejectLogAt === 0 || now - this.lastRejectLogAt >= 30000) {
            this.log(uiText("[{0}] UDP 会话表已满且没有可回收的空闲会话，暂时丢弃来自 {1} 的数据", { 0: this.name, 1: key }), 'warn');
            this.lastRejectLogAt = now;
          }
          return;
        }
        this.closeSession(oldest);
      }
      const backendSocket = dgram.createSocket('udp4');
      session = {
        id: this.nextSessionId++, key, socket: backendSocket, clientAddress: rinfo.address, clientPort: rinfo.port,
        startedAt: now, lastActive: now, bytesIn: 0, bytesOut: 0, closed: false,
      };
      this.sessions.set(key, session);
      created = true;
      backendSocket.on('message', (data: Buffer) => this.onBackendMessage(gen, session!, data));
      backendSocket.on('error', (error) => { if (this.isActive(gen)) { this.log(uiText("[{0}] UDP 服务会话 socket 错误: {1}", { 0: this.name, 1: error.message }), 'warn'); this.closeSession(session!); } });
    }
    this.sendToBackend(gen, session, msg, created);
  }

  private sendToBackend(gen: number, session: UdpSession, data: Buffer, created: boolean): void {
    if (!this.isActive(gen) || session.closed) return;
    try {
      session.socket.send(data, this.backendPort, this.backendIp, (error) => {
        if (error) { if (this.isActive(gen)) { this.log(uiText("[{0}] UDP 转发到服务失败: {1}", { 0: this.name, 1: error.message }), 'warn'); this.closeSession(session); } return; }
        if (!this.isActive(gen) || session.closed) return;
        const now = this.engine.now();
        session.lastActive = now; session.bytesIn += data.length; this.bytesIn += data.length; this.packetsIn++;
        if (created && this.sessionLogs < 30) {
          this.log(uiText("[{0}] UDP 新会话 {1}:{2}", { 0: this.name, 1: session.clientAddress, 2: session.clientPort }));
          this.sessionLogs++;
        }
      });
    } catch (error) {
      this.log(uiText("[{0}] UDP 转发到服务失败: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn');
      this.closeSession(session);
    }
  }

  private onBackendMessage(gen: number, session: UdpSession, data: Buffer): void {
    if (!this.isActive(gen) || session.closed || !this.socket) return;
    try {
      this.socket.send(data, session.clientPort, session.clientAddress, (error) => {
        if (error) { if (this.isActive(gen)) this.log(uiText("[{0}] UDP 回包发送失败: {1}", { 0: this.name, 1: error.message }), 'warn'); return; }
        if (!this.isActive(gen) || session.closed) return;
        session.lastActive = this.engine.now(); session.bytesOut += data.length; this.bytesOut += data.length; this.packetsOut++;
      });
    } catch (error) {
      this.log(uiText("[{0}] UDP 回包发送失败: {1}", { 0: this.name, 1: error instanceof Error ? error.message : String(error) }), 'warn');
    }
  }

  private closeSession(session: UdpSession): void {
    if (session.closed) return;
    session.closed = true;
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    try { session.socket.removeAllListeners(); session.socket.close(); } catch { /* ignore */ }
  }

  protected async tick(gen: number): Promise<void> {
    if (!this.isActive(gen) || this.tickBusy) return;
    this.tickBusy = true;
    try {
      let now = this.engine.now();
      for (const session of [...this.sessions.values()]) {
        if (now - session.lastActive > this.engine.udpSessionIdleMs) this.closeSession(session);
      }
      if (this.useUpnp && this.engine.upnp && now >= this.upnpNextAt) {
        await this.runUpnp(gen);
        if (!this.isActive(gen)) return;
        now = this.engine.now();
      }
      // PortSniper 锁定丢失后 socket 会被关闭；由 NAThelper 自己的 tick 负责重新狙击（没有额外后台线程）。
      if (this.usePortSniper && !this.socket && now >= this.nextKeepaliveAt) {
        await this.recoverSniper(gen);
        if (!this.isActive(gen)) return;
        now = this.engine.now();
      }
      if (now >= this.nextKeepaliveAt && this.socket) {
        this.nextKeepaliveAt = now + (this.haveMapping ? this.engine.udpKeepaliveMs : this.engine.retryMs);
        try {
          const endpoint = await queryUdpStunOnSocket(this.socket, this.stunIp, this.stunPort, 1400);
          if (!this.isActive(gen)) return;
          if (this.usePortSniper) {
            const expected = this.stunEndpoint;
            if (!expected || endpoint.port !== this.sniperExternalPort || endpoint.address !== expected.address) {
              this.log(uiText("[{0}] PortSniper 锁定已丢失：期望 {1}:{2}，实际 {3}:{4}；将重新狙击", { 0: this.name, 1: expected?.address ?? '?', 2: this.sniperExternalPort, 3: endpoint.address, 4: endpoint.port }), 'warn');
              await this.recoverSniper(gen);
              return;
            }
          }
          this.haveMapping = true; this.lastStunResponseAt = this.engine.now();
          this.sniperKeepaliveFailures = 0;
          this.engine.reportStun(this, endpoint);
          if (this.usePortSniper && this.isActive(gen) && this.statusKind !== 'error') this.setStatus('running', uiText("运行中 · PortSniper"));
        } catch (error) {
          if (!this.isActive(gen)) return;
          now = this.engine.now();
          this.stunFailCount++;
          if (this.usePortSniper) this.sniperKeepaliveFailures++;
          this.nextKeepaliveAt = Math.min(this.nextKeepaliveAt, now + this.engine.retryMs);
          if (this.stunFailCount === 1 || this.stunFailCount % 10 === 0) {
            this.log(uiText("[{0}] UDP STUN 查询失败: {1}（{2} 秒后重试）", { 0: this.name, 1: error instanceof Error ? error.message : String(error), 2: Math.round(this.engine.retryMs / 1000) }), 'warn');
          }
          if (this.usePortSniper && this.sniperKeepaliveFailures >= 3) {
            this.log(uiText("[{0}] PortSniper 保活连续失败 {1} 次，开始自动重新狙击", { 0: this.name, 1: this.sniperKeepaliveFailures }), 'warn');
            await this.recoverSniper(gen);
            return;
          }
          this.setStatus('running', this.mappingReady ? uiText("运行中 · STUN 保活异常") : uiText("UDP 已绑定 {0}，等待 STUN 响应…", { 0: this.localPort }));
        }
      }
      now = this.engine.now();
      if (this.haveMapping && this.lastStunResponseAt > 0 && now - this.lastStunResponseAt > 90000 && now - this.lastWarningAt > 30000) {
        this.lastWarningAt = now;
        this.log(uiText("[{0}] 警告: STUN 已超过 90 秒无响应，仍继续重试", { 0: this.name }), 'warn');
        this.setStatus('running', uiText("运行中 · STUN 保活异常"));
      }
    } finally { this.tickBusy = false; }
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

  public getConnectionViews(): ConnectionView[] {
    return [...this.sessions.values()].map((session) => ({
      id: session.id, protocol: 'udp', peer: `${session.clientAddress}:${session.clientPort}`,
      startedAt: session.startedAt, lastActive: session.lastActive, bytesIn: session.bytesIn, bytesOut: session.bytesOut,
    }));
  }

  public async cleanup(): Promise<void> {
    const gen = this.generation;
    const inflight = this.upnpInflight;
    // 主动 abort 在途 mapPort，避免 stop/shutdown 被 5 秒单请求 + 多步串行拖到被外壳强杀。
    try { this.upnpAbort?.abort(); } catch { /* ignore */ }
    const sniperSession = this.sniperSession; this.sniperSession = null;
    const pendingRun = this.sniperRun; this.sniperRun = null;
    if (sniperSession) sniperSession.stop();
    for (const session of [...this.sessions.values()]) this.closeSession(session);
    if (this.socket) {
      const socket = this.socket; this.socket = null;
      try { socket.removeAllListeners(); socket.close(); } catch { /* ignore */ }
    }
    if (pendingRun) {
      await Promise.race([
        pendingRun.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1500); timer.unref?.(); }),
      ]);
    }
    // 先在途的 mapPort 落地（旧 generation 会自己 deletePort），再删已记录或可能已建立的端口。
    if (inflight) await inflight.catch(() => undefined);
    if (this.generation !== gen) return; // 旧清理不得改写新运行的状态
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
