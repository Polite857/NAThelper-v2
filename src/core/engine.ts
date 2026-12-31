/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { getUiLang, normalizeUiLang, setUiLang, uiText } from '../shared/i18n';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_STUN_TEXT, MAX_BLACK_RULES, MAX_MAPPINGS, NOTIFY_SCRIPT_MAX_BYTES } from '../shared/constants';
import type { ActionResult, AddMappingInput, BlacklistRuleView, Bootstrap, ConnectionView, LiveState, LogEntry, LogLevel, MappingView, NotifyScriptChoices, NotifyScriptOption, PersistedSettings, PortCheckResult, PortSniperWindowInfo, Protocol, UiFieldPatch } from '../shared/types';
import { errorMessage, intToIpv4, ipv4ToInt, isLoopbackHost, isValidIpv4, mappingKey, normalizeBackendHost, parseEndpoint, parsePort, parseStunEndpoint } from '../shared/validation';
import { Blacklist } from './blacklist';
import { LogStore } from './logger';
import { NotificationQueue, findAutoNotifyScript, findPython, resolveNotifyScriptPath, type NotificationRunner } from './notification';
import { buildNotifyScriptChoices, isNotifyScriptPath, sameNotifyPath } from './notify-script-catalog';
import { probeSniperWindow, type PortSniperTuning } from './portsniper';
import { MappingRuntime, type MappingRuntimeInit } from './runtime-base';
import { UdpRuntime } from './udp-runtime';
import { TcpRuntime } from './tcp-runtime';
import { probeTcpPort, probeUdpPort } from './stun';
import { SettingsStore } from './settings-store';
import { UpnpManager } from './upnp';


export interface KeeperOptions { enabled: boolean; host: string; port: number; }

export interface EngineOptions {
  store: SettingsStore;
  baseDir: string;
  now?: () => number;
  upnp?: UpnpManager | null;
  notify?: { runner?: NotificationRunner; recheckMs?: number; backoffMs?: number[]; execTimeoutMs?: number; fileLog?: boolean; };
  keeper?: Partial<KeeperOptions>;
  tickMs?: number;
  udpKeepaliveMs?: number;
  tcpKeepaliveMs?: number;
  retryMs?: number;
  udpSessionIdleMs?: number;
  upnpRenewMs?: number;
  upnpRetryMs?: number;
  btSweepMs?: number;
  logStore?: LogStore;
  sniper?: Partial<PortSniperTuning>;
  /** engine.shutdown 的总预算，必须小于外壳等待 Node 退出的 5000ms，给 process.exit 留余量。 */
  shutdownBudgetMs?: number;
}

export class Engine {
  readonly logs: LogStore;
  readonly blacklist: Blacklist;
  readonly store: SettingsStore;
  readonly baseDir: string;
  readonly upnp: UpnpManager | null;
  readonly keeper: KeeperOptions;
  readonly tickMs: number;
  readonly udpKeepaliveMs: number;
  readonly tcpKeepaliveMs: number;
  readonly retryMs: number;
  readonly udpSessionIdleMs: number;
  readonly upnpRenewMs: number;
  readonly upnpRetryMs: number;
  readonly sniperTuning: Partial<PortSniperTuning>;
  readonly shutdownBudgetMs: number;

  private readonly clock: () => number;
  private readonly runtimes = new Map<number, MappingRuntime>();
  private readonly notifications: NotificationQueue;
  private nextId = 0;
  private btTimer: NodeJS.Timeout | null = null;
  private btSweeping = false;
  private portCheckBusy = false;
  private sniperProbeBusy = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: EngineOptions) {
    this.clock = options.now ?? (() => Date.now());
    this.store = options.store; this.baseDir = path.resolve(options.baseDir);
    this.logs = options.logStore ?? new LogStore({ now: this.clock });
    this.blacklist = new Blacklist({ now: this.clock });
    this.upnp = options.upnp === undefined ? new UpnpManager({ now: this.clock }) : options.upnp;
    this.keeper = { enabled: options.keeper?.enabled ?? true, host: options.keeper?.host ?? 'www.baidu.com', port: options.keeper?.port ?? 80 };
    this.tickMs = options.tickMs ?? 250;
    this.udpKeepaliveMs = options.udpKeepaliveMs ?? 30_000;
    this.tcpKeepaliveMs = options.tcpKeepaliveMs ?? 30_000;
    this.retryMs = options.retryMs ?? 5_000;
    this.udpSessionIdleMs = options.udpSessionIdleMs ?? 300_000;
    this.upnpRenewMs = options.upnpRenewMs ?? 25 * 60 * 1000;
    this.upnpRetryMs = options.upnpRetryMs ?? 60_000;
    this.sniperTuning = options.sniper ?? {};
    this.shutdownBudgetMs = options.shutdownBudgetMs ?? 4000;
    this.notifications = new NotificationQueue({
      baseDir: this.baseDir,
      log: (text, level) => this.log(text, level ?? 'info'),
      runner: options.notify?.runner,
      recheckMs: options.notify?.recheckMs,
      backoffMs: options.notify?.backoffMs,
      execTimeoutMs: options.notify?.execTimeoutMs,
      fileLog: options.notify?.fileLog ?? true,
      onResult: (mappingId, success, _port, _script, detail) => this.onNotifyResult(mappingId, success, detail),
    });
    this.btTimer = setInterval(() => this.scanBtGuard(), options.btSweepMs ?? 1000);
    this.btTimer.unref?.();
  }

  private blockedByShutdown<T = undefined>(): ActionResult<T> | null {
    return this.shuttingDown ? { ok: false, error: uiText("应用正在退出，已拒绝修改操作") } : null;
  }

  now(): number { return this.clock(); }
  log(text: string, level: LogLevel = 'info'): void { this.logs.add(text, level); }

  getBootstrap(appVersion: string, connectionId: number | null = null): Bootstrap {
    return {
      appVersion, mappings: this.mappingViews(), logs: this.localizeLogs(this.logs.all()), blacklist: this.blacklist.snapshot(),
      settings: this.store.get(), uiLang: getUiLang(), baseDir: this.baseDir, connectionId,
    };
  }

  getLiveState(sinceLogSeq: number, connectionId: number | null): LiveState {
    return {
      now: this.now(), mappings: this.mappingViews(), logs: this.localizeLogs(this.logs.since(sinceLogSeq)),
      blacklist: this.blacklist.snapshot(), connectionId, connections: connectionId === null ? [] : this.getConnections(connectionId),
      settings: this.store.get(),
      uiLang: getUiLang(),
    };
  }

  private localizeLogs(entries: LogEntry[]): LogEntry[] {
    return entries.map((entry) => ({ ...entry, text: uiText(entry.text) }));
  }

  mappingViews(): MappingView[] { return [...this.runtimes.values()].sort((a, b) => a.id - b.id).map((rt) => rt.view()); }
  getConnections(id: number | null): ConnectionView[] { return id === null ? [] : this.runtimes.get(id)?.getConnectionViews() ?? []; }
  totalTcpConnections(): number { let n = 0; for (const rt of this.runtimes.values()) if (rt.protocol === 'tcp') n += rt.getConnectionViews().length; return n; }
  updateUiFields(patch: UiFieldPatch): PersistedSettings { return this.store.patchUiFields(patch); }

  setUiLang(lang: unknown): ActionResult<PersistedSettings> {
    const normalized = normalizeUiLang(lang);
    if (!normalized) return { ok: false, error: uiText("不支持的界面语言: {0}", { 0: String(lang) }) };
    const settings = this.store.setUiLang(normalized);
    setUiLang(normalized);
    return { ok: true, value: settings };
  }

  /** 供 PortSniper 扫描避开其它映射已占用的本地端口（含正在 sniper 搜索的映射）。 */
  reservedLocalPorts(protocol: Protocol, exceptId: number): number[] {
    const ports: number[] = [];
    for (const rt of this.runtimes.values()) { if (rt.id !== exceptId && rt.protocol === protocol && rt.localPort > 0) ports.push(rt.localPort); }
    return ports;
  }

  private rejectAdd(reason: string): ActionResult<number> {
    this.log(uiText("添加映射失败: {0}", { 0: reason }), 'warn');
    return { ok: false, error: reason };
  }

  addMapping(input: AddMappingInput): ActionResult<number> {
    if (this.shuttingDown) return this.rejectAdd(uiText("应用正在退出"));
    const stun = parseStunEndpoint(input.stun ?? '');
    if (!stun.ok) return this.rejectAdd(stun.error);
    const usePortSniper = input.usePortSniper === true;
    const localText = (input.localPort ?? '').trim();
    let localPort = 0; let autoPort = false;
    if (usePortSniper) {
      // PortSniper 模式：本地端口由命中结果分配；表单里的本地端口字段不参与。
      autoPort = true;
    } else if (!localText) autoPort = true;
    else {
      const parsed = parsePort(localText);
      if (parsed === null) return this.rejectAdd(uiText("本地端口无效（应为 1-65535，留空则随机）"));
      localPort = parsed;
    }
    const backendHost = normalizeBackendHost(input.backendHost ?? '');
    if (backendHost.length > 100) return this.rejectAdd(uiText("服务地址过长（最多 100 个字符）"));
    const backendPort = parsePort(input.backendPort ?? '');
    if (backendPort === null) return this.rejectAdd(uiText("服务端口无效（应为 1-65535）"));
    const protocol: Protocol = input.protocol === 'tcp' ? 'tcp' : 'udp';
    let sniperExternalPort = 0;
    if (usePortSniper) {
      const parsedExternal = parsePort(input.sniperExternalPort ?? '');
      if (parsedExternal === null) return this.rejectAdd(uiText("外部端口无效（应为 1-65535）"));
      if (parsedExternal < 1024) return this.rejectAdd(uiText("PortSniper 外部端口应在 1024–65535 之间"));
      sniperExternalPort = parsedExternal;
      for (const existing of this.runtimes.values()) {
        if (existing.usePortSniper && existing.protocol === protocol && existing.sniperExternalPort === sniperExternalPort) {
          return this.rejectAdd(uiText("外部端口 {0}（{1}）已被另一个 PortSniper 映射使用", { 0: sniperExternalPort, 1: protocol.toUpperCase() }));
        }
      }
    } else {
      if (!autoPort && localPort === backendPort && isLoopbackHost(backendHost)) return this.rejectAdd(uiText("本地端口不能与服务端口相同（会形成回环）"));
      if (!autoPort) {
        for (const existing of this.runtimes.values()) {
          if (existing.protocol === protocol && existing.localPort === localPort) {
            const key = mappingKey(existing.protocol, existing.localPort);
            return this.rejectAdd(uiText("本地端口 {0} 已被另一个 {1} 映射使用（路由键 {2}）", { 0: localPort, 1: protocol.toUpperCase(), 2: key }));
          }
        }
      }
    }
    if (this.runtimes.size >= MAX_MAPPINGS) return this.rejectAdd(uiText("最多只能建立 {0} 个映射", { 0: MAX_MAPPINGS }));

    const id = ++this.nextId;
    const typedName = (input.name ?? '').trim().slice(0, 48);
    const name = typedName || uiText("{0} 映射 {1}", { 0: protocol.toUpperCase(), 1: id });
    const notifyRaw = (input.notifyScript ?? '').trim();
    let notifyPath = resolveNotifyScriptPath(notifyRaw, this.baseDir) ?? '';
    if (!notifyPath) {
      const saved = this.store.lookupNotifyScriptForName(name);
      if (saved) notifyPath = resolveNotifyScriptPath(saved, this.baseDir) ?? '';
    }
    if (notifyRaw) this.store.recordNotifyScriptInput(notifyRaw);
    this.store.patchUiFields({
      lastBackendHost: backendHost, lastStun: (input.stun ?? '').trim() || DEFAULT_STUN_TEXT, lastUsePortSniper: usePortSniper,
      ...(usePortSniper ? { lastSniperExternalPort: String(sniperExternalPort) } : {}),
    });
    if (typedName) this.store.recordMappingName(typedName);
    if (notifyPath) this.store.setNotifyScriptForName(name, notifyPath);

    const config: MappingRuntimeInit = {
      name, protocol, localPort, autoPort, backendHost, backendPort, stunHost: stun.value.host, stunPort: stun.value.port,
      // PortSniper 命中后本地端口才确定；UPnP 不改变 STUN 拿到的运营商侧公网端口，
      // 而是为路由器这一层 NAT 建立同一本地端口的入站映射（双重 NAT 必需）。
      useUpnp: !!input.useUpnp,
      proxyProtocol: protocol === 'tcp' && !!input.proxyProtocol, proxyV1: protocol === 'tcp' && !!input.proxyProtocol && !!input.proxyV1,
      btGuard: protocol === 'tcp' && !!input.btGuard, notifyScript: notifyPath, usePortSniper, sniperExternalPort,
    };
    const rt: MappingRuntime = protocol === 'tcp' ? new TcpRuntime(this, id, config) : new UdpRuntime(this, id, config);
    this.runtimes.set(id, rt);
    this.log(uiText("添加映射: {0} ({1})，服务 {2}:{3}{4}", { 0: name, 1: protocol.toUpperCase(), 2: backendHost, 3: backendPort, 4: usePortSniper ? uiText(" · PortSniper 外部端口 {0}", { 0: sniperExternalPort }) : '' }), 'success');
    if (usePortSniper && input.useUpnp) this.log(uiText("[{0}] 已启用 PortSniper + UPnP：命中后会为锁定的本地端口建立路由器映射（双重 NAT 需要）", { 0: name }), 'info');
    if (rt.btGuard) this.log(uiText("[{0}] 已启用 BT 反吸血（每映射开关）", { 0: name }));
    if (notifyPath) {
      const exists = fs.existsSync(notifyPath);
      this.log(uiText("[{0}] 通知脚本已设置为 {1}{2}", { 0: name, 1: notifyPath, 2: exists ? '' : uiText("（当前不存在，触发时回退自动查找）") }), exists ? 'info' : 'warn');
    }
    rt.start();
    return { ok: true, value: id };
  }

  async startMapping(id: number): Promise<ActionResult> {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const rt = this.runtimes.get(id);
    if (!rt) { this.log(uiText("启动失败: 找不到映射 #{0}", { 0: id }), 'warn'); return { ok: false, error: uiText("找不到映射") }; }
    if (rt.state === 'stopping') { this.log(uiText("启动跳过: {0} 正在停止，请稍后再试", { 0: rt.name })); return { ok: false, error: uiText("映射正在停止，请稍后再启动") }; }
    if (rt.running) { this.log(uiText("启动跳过: {0} 已经在运行", { 0: rt.name })); return { ok: false, error: uiText("映射已经在运行") }; }
    if (rt.start()) { this.log(uiText("启动映射: {0}", { 0: rt.name })); return { ok: true }; }
    return { ok: false, error: uiText("无法启动映射") };
  }

  async stopMapping(id: number): Promise<ActionResult> {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const rt = this.runtimes.get(id);
    if (!rt) { this.log(uiText("停止失败: 找不到映射 #{0}", { 0: id }), 'warn'); return { ok: false, error: uiText("找不到映射") }; }
    if (!rt.running && rt.state !== 'stopping') { this.log(uiText("停止跳过: {0} 当前未运行", { 0: rt.name })); return { ok: false, error: uiText("映射当前未运行") }; }
    const cancel = this.notifications.cancelMapping(id);
    await rt.stop();
    await cancel;
    this.log(uiText("停止映射: {0}", { 0: rt.name })); return { ok: true };
  }

  async deleteMapping(id: number): Promise<ActionResult> {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const rt = this.runtimes.get(id);
    if (!rt) { this.log(uiText("删除失败: 找不到映射 #{0}", { 0: id }), 'warn'); return { ok: false, error: uiText("找不到映射") }; }
    // 同步完成“从 Map 移除 + 标记 deleted”：之后任何并发 startMapping 都找不到/启动不了这个运行时。
    this.runtimes.delete(id);
    const cancel = this.notifications.cancelMapping(id);
    await rt.destroy();
    await cancel;
    this.log(uiText("删除映射: {0}", { 0: rt.name })); return { ok: true };
  }

  async stopAllMappings(): Promise<ActionResult> {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const all = [...this.runtimes.values()];
    const cancels = all.map((rt) => this.notifications.cancelMapping(rt.id));
    await Promise.all(all.map((rt) => rt.stop()));
    await Promise.all(cancels);
    this.log(uiText("全部映射已停止"));
    return { ok: true };
  }

  async setBtGuard(id: number, enabled: boolean): Promise<ActionResult> {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const rt = this.runtimes.get(id);
    if (!rt) { this.log(uiText("BT 反吸血: 找不到选中的映射"), 'warn'); return { ok: false, error: uiText("找不到映射") }; }
    if (rt.protocol !== 'tcp' && enabled) { const msg = uiText("BT 反吸血只对 TCP 映射有效"); this.log(uiText("BT 反吸血: {0}", { 0: msg }), 'warn'); return { ok: false, error: msg }; }
    if (rt.btGuard === enabled) return { ok: true };
    rt.btGuard = enabled;
    this.log(uiText("BT 反吸血: 映射 {0} 已{1}（立即生效）", { 0: rt.name, 1: enabled ? uiText("开启") : uiText("关闭") }));
    if (enabled) this.scanBtGuard();
    return { ok: true };
  }

  applyNotifyScript(id: number, input: string): ActionResult {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const rt = this.runtimes.get(id);
    if (!rt) { this.log(uiText("选择通知脚本失败: 请先在列表中选择一个映射"), 'warn'); return { ok: false, error: uiText("请先选择映射") }; }
    const raw = (input ?? '').trim();
    const resolved = raw ? resolveNotifyScriptPath(raw, this.baseDir) ?? '' : '';
    // 关键：先校验候选，校验失败时完全不改 rt.notifyScript / settings / 通知队列。
    if (resolved) {
      const invalid = this.validateNotifyScriptSelection(resolved);
      if (invalid) { this.log(uiText("[{0}] 选择通知脚本失败（当前生效配置未改动）: {1}", { 0: rt.name, 1: invalid }), 'warn'); return { ok: false, error: invalid }; }
    }
    if (sameNotifyPath(rt.notifyScript, resolved)) {
      if (resolved) this.store.recordNotifyScriptInput(resolved);
      return { ok: true };
    }
    rt.notifyScript = resolved;
    this.store.recordNotifyScriptInput(resolved);
    this.store.setNotifyScriptForName(rt.name, resolved || null);
    if (!resolved) {
      this.log(uiText("[{0}] 已选择“自动按端口查找”（未指定固定通知脚本）", { 0: rt.name }));
    } else {
      this.log(uiText("[{0}] 已选择通知脚本: {1}", { 0: rt.name, 1: resolved }), 'success');
    }
    // 旧脚本的排队/在途任务立即作废（含清除脚本、无端口可用的情况）。
    void this.notifications.cancelMapping(id);
    const port = this.currentPublicPort(rt);
    if (rt.running && rt.mappingReady && port >= 1024) {
      this.dispatchNotification(rt, 'script-changed');
    } else if (rt.running) {
      this.log(uiText("[{0}] 通知脚本已变更；当前尚无可用公网端口，待映射建立后执行", { 0: rt.name }));
    }
    return { ok: true };
  }

  private validateNotifyScriptSelection(scriptPath: string): string | null {
    let st: fs.Stats;
    try { st = fs.statSync(scriptPath); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' ? uiText("通知脚本不存在: {0}", { 0: scriptPath }) : uiText("无法加载通知脚本: {0}", { 0: errorMessage(error) });
    }
    if (!st.isFile()) return uiText("通知脚本路径不是普通文件: {0}", { 0: scriptPath });
    if (!isNotifyScriptPath(scriptPath)) return uiText("不支持的通知脚本类型（仅 .py / .cmd / .bat / .exe）");
    if (st.size <= 0) return uiText("通知脚本文件为空，无法作为有效脚本");
    try {
      if (path.extname(scriptPath).toLowerCase() === '.py' && st.size <= NOTIFY_SCRIPT_MAX_BYTES) {
        const content = fs.readFileSync(scriptPath, 'utf8').replace(/^\uFEFF/, '');
        const syntax = this.validatePythonScript(scriptPath, content);
        if (syntax) return syntax;
      } else {
        // 文本脚本/EXE 至少确认当前权限可读，避免“列表里可选、执行时才失败”。
        const fd = fs.openSync(scriptPath, 'r'); try { const probe = Buffer.alloc(1); fs.readSync(fd, probe, 0, 1, 0); } finally { fs.closeSync(fd); }
      }
    } catch (error) { return uiText("无法加载通知脚本: {0}", { 0: errorMessage(error) }); }
    return null;
  }

  /** 通知脚本选择列表：只读元数据与路径，不返回/不修改脚本源码，也不执行任何脚本。 */
  getNotifyScriptChoices(mappingId: number | null): ActionResult<NotifyScriptChoices> {
    const settings = this.store.get();
    const referenced = [...settings.notifyScriptHistory, ...Object.values(settings.notifyByMappingName)];
    if (mappingId === null) {
      const effectivePath = this.resolveExistingScript(settings.lastNotifyScript, this.baseDir);
      const source: NotifyScriptChoices['source'] = effectivePath ? 'configured' : 'auto';
      const value = buildNotifyScriptChoices({
        baseDir: this.baseDir, mappingId: null, mappingName: uiText("新建映射默认"), currentPath: settings.lastNotifyScript,
        effectivePath: effectivePath ?? '', effectiveSource: source, referencedPaths: referenced,
      });
      return { ok: true, value };
    }
    const rt = this.runtimes.get(mappingId);
    if (!rt) return { ok: false, error: uiText("找不到映射") };
    const eff = this.resolveEffectiveScript(rt);
    const value = buildNotifyScriptChoices({
      baseDir: this.baseDir, mappingId: rt.id, mappingName: rt.name, currentPath: rt.notifyScript,
      effectivePath: eff.path, effectiveSource: eff.source, referencedPaths: referenced,
    });
    return { ok: true, value };
  }

  private resolveExistingScript(input: string, baseDir: string): string | null {
    const resolved = resolveNotifyScriptPath(input, baseDir);
    if (!resolved) return null;
    try { return fs.statSync(resolved).isFile() ? resolved : null; } catch { return null; }
  }

  private resolveEffectiveScript(rt: MappingRuntime): { path: string; source: 'configured' | 'auto' | 'none' } {
    if (rt.notifyScript) {
      try { if (fs.statSync(rt.notifyScript).isFile()) return { path: rt.notifyScript, source: 'configured' }; } catch { /* 不存在则回退自动查找 */ }
    }
    const auto = findAutoNotifyScript(this.baseDir, rt.backendPort, rt.localPort);
    if (auto) return { path: auto, source: 'auto' };
    return { path: '', source: 'none' };
  }

  private validatePythonScript(scriptPath: string, content: string): string | null {
    const python = findPython(this.baseDir);
    if (!python) return null; // 没有 Python 时做不了语法校验；选择仍可成功，执行时会给出原有错误提示
    const check = spawnSync(python.command, [...python.prefixArgs, '-c', 'import sys; compile(sys.stdin.buffer.read(), sys.argv[1], "exec")', scriptPath], {
      input: Buffer.from(content, 'utf8'), timeout: 4000, windowsHide: true, encoding: 'utf8',
    });
    if (check.error) return uiText("无法校验 Python 语法: {0}", { 0: check.error.message });
    if (check.status !== 0) {
      const detail = (check.stderr || '').trim().split(/\r?\n/).slice(-3).join(' ');
      return uiText("Python 语法校验失败：{0}", { 0: detail || uiText("退出码 {0}", { 0: check.status }) });
    }
    return null;
  }

  testNotifyScript(id: number): ActionResult {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const rt = this.runtimes.get(id);
    if (!rt) return { ok: false, error: uiText("找不到映射") };
    if (!rt.running) return { ok: false, error: uiText("映射未运行，无法测试通知") };
    const port = this.currentPublicPort(rt);
    if (!rt.mappingReady || port < 1024) return { ok: false, error: uiText("映射尚无可用公网端口，无法测试通知") };
    const eff = this.resolveEffectiveScript(rt);
    if (!eff.path || !fs.existsSync(eff.path)) return { ok: false, error: uiText("未找到可用的通知脚本") };
    rt.lastNotifyAt = this.now(); rt.notifyLastResult = uiText("等待执行");
    this.notifications.enqueue(eff.path, port, rt.name, rt.id);
    this.log(uiText("[{0}] 手动触发通知测试: {1} 端口 {2}", { 0: rt.name, 1: eff.path, 2: port }));
    return { ok: true };
  }

  private currentPublicPort(rt: MappingRuntime): number {
    return parseEndpoint(rt.publicAddress)?.port ?? 0;
  }

  private findEffectiveScript(rt: MappingRuntime, port: number): string | null {
    if (rt.notifyScript) {
      if (fs.existsSync(rt.notifyScript)) return rt.notifyScript;
      this.log(uiText("[{0}] 指定的通知脚本不存在: {1}，回退到按端口自动查找", { 0: rt.name, 1: rt.notifyScript }), 'warn');
    }
    const auto = findAutoNotifyScript(this.baseDir, rt.backendPort, rt.localPort);
    if (!auto) {
      this.log(uiText("[{0}] 外部端口更新为 {1}，未找到通知脚本（服务端口 {2} / 本地端口 {3}）", { 0: rt.name, 1: port, 2: rt.backendPort, 3: rt.localPort }), 'warn');
      return null;
    }
    return auto;
  }

  private dispatchNotification(rt: MappingRuntime, reason: 'port-changed' | 'script-changed'): void {
    if (this.shuttingDown) return;
    const port = this.currentPublicPort(rt);
    if (!rt.running || port < 1024) return;
    const script = this.findEffectiveScript(rt, port);
    if (!script) return;
    rt.lastNotifyAt = this.now(); rt.notifyLastResult = uiText("等待执行");
    this.notifications.enqueue(script, port, rt.name, rt.id);
    if (reason === 'script-changed') this.log(uiText("[{0}] 通知脚本已变更，立即对当前外部端口 {1} 执行 {2}", { 0: rt.name, 1: port, 2: script }), 'info');
    else this.log(uiText("[{0}] 外部端口更新为 {1}，已交给通知线程执行 {2}", { 0: rt.name, 1: port, 2: script }));
  }

  private onNotifyResult(mappingId: number, success: boolean, detail: string): void {
    const rt = this.runtimes.get(mappingId); if (!rt) return;
    rt.lastNotifyAt = this.now(); rt.notifyLastResult = success ? uiText("成功") : uiText("失败：{0}", { 0: detail });
  }

  /** 运行线程报告 STUN 端点（UPnP 是否采用由 refreshPublic 统一决定）。 */
  reportStun(rt: MappingRuntime, endpoint: { address: string; port: number }): void {
    rt.stunEndpoint = endpoint; rt.stunOkCount++; rt.lastKeepalive = this.now();
    this.refreshPublic(rt);
  }

  /** 统一计算对外地址：UPnP 外部 IP 是公网时优先 UPnP，否则用 STUN。 */
  refreshPublic(rt: MappingRuntime): void {
    const upnpPublic = rt.upnpMapped && rt.upnpIsPublic && rt.upnpExtIp && rt.upnpExtPort > 0
      ? { address: rt.upnpExtIp, port: rt.upnpExtPort } : null;
    const endpoint = upnpPublic ?? rt.stunEndpoint;
    const address = endpoint ? `${endpoint.address}:${endpoint.port}` : '';
    const previous = rt.publicAddress;
    rt.publicAddress = address;
    rt.mappingReady = !!endpoint;
    if (rt.running && rt.statusKind !== 'error') {
      if (address) { rt.statusKind = 'running'; rt.status = rt.usePortSniper ? uiText("运行中 · PortSniper") : (rt.upnpMapped ? uiText("运行中 · UPnP") : uiText("运行中")); }
    }
    if (address && address !== previous) this.log(uiText("[{0}] {1}: {2}", { 0: rt.name, 1: previous ? uiText("公网映射已更新") : uiText("公网映射已就绪"), 2: address }), 'success');
    if (rt.running && endpoint && endpoint.port >= 1024 && rt.lastNotifiedPort !== endpoint.port) {
      rt.lastNotifiedPort = endpoint.port;
      this.dispatchNotification(rt, 'port-changed');
    }
  }

  btGuardWouldReject(self: MappingRuntime, peerIp: string): boolean {
    if (!self.btGuard) return false;
    for (const rt of this.runtimes.values()) {
      if (rt.protocol !== 'tcp' || !rt.running || !rt.btGuard) continue;
      if (rt.getBtPeerIps().includes(peerIp)) return true;
    }
    return false;
  }

  banForBt(ip: string, mapId: number, how: string | null): boolean {
    const note = mapId > 0 ? uiText("BT反吸血程序封禁（映射#{0}）", { 0: mapId }) : uiText("BT反吸血程序封禁");
    const rule = this.blacklist.addAuto(ip, mapId, note);
    const killed = this.killConnectionsInRange(ipv4ToInt(ip), ipv4ToInt(ip), mapId);
    if (rule) {
      this.log(how ? uiText("BT 反吸血: {0} {1}，已封禁（备注：{2}）", { 0: ip, 1: how, 2: note }) : uiText("BT 反吸血: {0} 同时存在多条入站连接，已封禁（备注：{1}）", { 0: ip, 1: note }), 'warn');
      if (killed > 0) this.log(uiText("黑名单规则已建立: {0}，已立即 RST 掉 {1} 条已建立连接", { 0: ip, 1: killed }), 'warn');
    } else if (killed > 0) {
      this.log(uiText("黑名单规则 {0} 命中 {1} 条已建立连接，已立即 RST", { 0: ip, 1: killed }), 'warn');
    }
    return rule !== null;
  }

  private scanBtGuard(): void {
    if (this.btSweeping || this.shuttingDown) return;
    this.btSweeping = true;
    try {
      const counts = new Map<string, { count: number; lastId: number }>();
      for (const rt of this.runtimes.values()) {
        if (rt.protocol !== 'tcp' || !rt.running || !rt.btGuard) continue;
        for (const ip of rt.getBtPeerIps()) {
          const entry = counts.get(ip);
          if (entry) { entry.count++; entry.lastId = rt.id; }
          else counts.set(ip, { count: 1, lastId: rt.id });
        }
      }
      for (const [ip, entry] of counts) {
        if (entry.count < 2) continue;
        if (this.blacklist.covers(ip, entry.lastId)) continue;
        if (this.blacklist.size() >= MAX_BLACK_RULES) break;
        this.banForBt(ip, entry.lastId, null);
      }
    } finally { this.btSweeping = false; }
  }

  private killConnectionsInRange(lo: number, hi: number, mapId: number): number {
    let killed = 0;
    for (const rt of this.runtimes.values()) {
      if (rt.protocol !== 'tcp') continue;
      if (mapId !== 0 && rt.id !== mapId) continue;
      killed += rt.abortConnectionsInRange(lo, hi);
    }
    return killed;
  }

  addBlacklistRule(ruleText: string): ActionResult {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const parsed = this.blacklist.addManual(ruleText);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const killed = this.killConnectionsInRange(parsed.value.lo, parsed.value.hi, 0);
    this.log(uiText("黑名单新增规则: {0}", { 0: ruleText.trim() }));
    if (killed > 0) this.log(uiText("黑名单规则已建立: {0}，已立即 RST 掉 {1} 条已建立连接", { 0: ruleText.trim(), 1: killed }), 'warn');
    return { ok: true };
  }

  deleteBlacklistRule(id: number): ActionResult {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    if (!this.blacklist.delete(id)) return { ok: false, error: uiText("找不到该规则") };
    this.log(uiText("黑名单已删除规则 #{0}", { 0: id }));
    return { ok: true };
  }

  clearBlacklist(): ActionResult {
    const blocked = this.blockedByShutdown(); if (blocked) return blocked;
    const count = this.blacklist.clear();
    this.log(uiText("黑名单已全部清空（{0} 条规则）", { 0: count }));
    return { ok: true };
  }

  clearLogs(): ActionResult {
    this.logs.clear(); this.log(uiText("日志已清空"));
    return { ok: true };
  }

  async checkExternalPort(portText: string, protocol: Protocol): Promise<ActionResult<PortCheckResult>> {
    if (this.portCheckBusy) {
      this.log(uiText("外部端口检查: 上一次检查还没结束，请稍候"), 'warn');
      return { ok: false, error: uiText("上一次检查还没结束") };
    }
    this.portCheckBusy = true;
    try {
      const port = parsePort(portText);
      if (port === null) {
        this.log(uiText("外部端口检查: 本地端口无效（应为 1-65535）"), 'warn');
        return { ok: false, error: uiText("本地端口无效（应为 1-65535）") };
      }
      const protoLabel = protocol === 'tcp' ? 'TCP' : 'UDP';
      if (protocol === 'udp') {
        const owner = [...this.runtimes.values()].find((rt) => rt.running && rt.protocol === 'udp' && rt.localPort === port);
        if (owner) {
          const endpoint = parseEndpoint(owner.publicAddress);
          if (owner.mappingReady && endpoint) {
            this.log(uiText("外部端口检查: 本地端口 {0} 正被 UDP 映射「{1}」占用，返回该映射当前记录的公网端点 {2}（未重新探测）", { 0: port, 1: owner.name, 2: owner.publicAddress }));
            return { ok: true, value: { ok: true, protocol, localPort: port, extPort: endpoint.port, extIp: endpoint.address, fromMapping: true } };
          }
          this.log(uiText("外部端口检查: 本地端口 {0} 正被 UDP 映射「{1}」占用，且该映射还没取得公网端点，请稍后再查", { 0: port, 1: owner.name }), 'warn');
          return { ok: false, error: uiText("该 UDP 映射还没有取得公网端点") };
        }
      }
      const stun = parseStunEndpoint(this.store.get().lastStun);
      if (!stun.ok) { this.log(uiText("外部端口检查: {0}", { 0: stun.error }), 'warn'); return { ok: false, error: stun.error }; }
      this.log(uiText("外部端口检查: 本地端口 {0}（{1} 探测）-> STUN {2}:{3}", { 0: port, 1: protoLabel, 2: stun.value.host, 3: stun.value.port }));
      try {
        const endpoint = protocol === 'tcp'
          ? await probeTcpPort(stun.value.host, stun.value.port, { localPort: port })
          : await probeUdpPort(port, stun.value.host, stun.value.port);
        this.log(uiText("外部端口检查: 本地端口 {0}（{1} 探测）-> 公网 {2}，外部端口 {3}", { 0: port, 1: protoLabel, 2: endpoint.address, 3: endpoint.port }), 'success');
        return { ok: true, value: { ok: true, protocol, localPort: port, extPort: endpoint.port, extIp: endpoint.address } };
      } catch (error) {
        const message = errorMessage(error);
        this.log(uiText("外部端口检查: 本地端口 {0}（{1} 探测）失败: {2}", { 0: port, 1: protoLabel, 2: message }), 'warn');
        return { ok: false, error: message };
      }
    } finally { this.portCheckBusy = false; }
  }

  async probePortSniperWindow(protocol: Protocol): Promise<ActionResult<PortSniperWindowInfo>> {
    if (this.sniperProbeBusy) return { ok: false, error: uiText("上一次 PortSniper 窗口探测还没结束，请稍候") };
    this.sniperProbeBusy = true;
    try {
      const stun = parseStunEndpoint(this.store.get().lastStun);
      if (!stun.ok) { this.log(uiText("探测窗口: {0}", { 0: stun.error }), 'warn'); return { ok: false, error: stun.error }; }
      const label = protocol.toUpperCase();
      this.log(uiText("探测窗口: 正在用 PortSniper 探测当前 {0} 分配窗口（STUN {1}:{2}）…", { 0: label, 1: stun.value.host, 2: stun.value.port }));
      try {
        const info = await probeSniperWindow({
          protocol, stunHost: stun.value.host, stunPort: stun.value.port, tuning: this.sniperTuning,
          excludedLocalPorts: this.reservedLocalPorts(protocol, -1),
        });
        this.log(uiText("探测窗口: {0} 公网出口 {1}:{2}，当前分配块 {3}–{4}，窗口 {5}–{6}（本地端口 {7}，{8} ms）", { 0: label, 1: info.publicIp, 2: info.extPort, 3: info.blockStart, 4: info.blockEnd, 5: info.windowStart, 6: info.windowEnd, 7: info.localPort, 8: info.rttMs }), 'success');
        return { ok: true, value: info };
      } catch (error) {
        const message = errorMessage(error);
        this.log(uiText("探测窗口: {0} 探测失败: {1}", { 0: label, 1: message }), 'warn');
        return { ok: false, error: message };
      }
    } finally { this.sniperProbeBusy = false; }
  }
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    // 先同步进入 shuttingDown：之后所有修改类 API 一律拒绝，HTTP server 仍可读但不能再启动运行时。
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      if (this.btTimer) { clearInterval(this.btTimer); this.btTimer = null; }
      const runtimes = [...this.runtimes.values()];
      const notificationDrain = this.notifications.stop(); // abort 所有在途通知并开始有限 drain
      const work = Promise.allSettled([...runtimes.map((rt) => rt.stop()), notificationDrain]);
      // 总截止：旧外壳只等 Node 5 秒就 Kill(entireProcessTree)，所以 Node 自身预算必须留出
      // main/appServer.close/process.exit 的余量。运行时 cleanup 会先 abort 在途 UPnP 再删端口。
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          work.then(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => { timedOut = true; resolve(); }, this.shutdownBudgetMs);
            timer.unref?.();
          }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
      if (timedOut) this.log(uiText("关闭清理超过 {0}ms 预算，停止等待剩余清理（进程即将退出）", { 0: this.shutdownBudgetMs }), 'warn');
    })();
    return this.shutdownPromise;
  }
}

export { intToIpv4, isValidIpv4 };
