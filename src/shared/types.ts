/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import type { UiLang } from './i18n';

export type Protocol = 'tcp' | 'udp';

export type LogLevel = 'info' | 'success' | 'warn' | 'error';

export interface LogEntry {
  seq: number;
  timestamp: number;
  text: string;
  level: LogLevel;
}

export interface MappingView {
  id: number;
  name: string;
  protocol: Protocol;
  localPort: number;
  backendHost: string;
  backendPort: number;
  stunHost: string;
  stunPort: number;
  autoPort: boolean;
  useUpnp: boolean;
  proxyProtocol: boolean;
  proxyV1: boolean;
  btGuard: boolean;
  notifyScript: string;
  usePortSniper: boolean;
  sniperExternalPort: number;
  sniperState: string;
  sniperDetail: string;
  sniperAttempts: number;
  sniperRounds: number;
  status: string;
  statusKind: 'idle' | 'starting' | 'waiting' | 'running' | 'error';
  publicAddress: string;
  mappingReady: boolean;
  upnpMapped: boolean;
  lastKeepalive: number | null;
  startTime: number;
  bytesIn: number;
  bytesOut: number;
  packetsIn: number;
  packetsOut: number;
  connectionCount: number;
  lastNotifiedPort: number;
  lastNotifyAt: number | null;
  notifyLastResult: string;
}

export interface ConnectionView {
  id: number;
  protocol: Protocol;
  peer: string;
  startedAt: number;
  lastActive: number;
  bytesIn: number;
  bytesOut: number;
}

export interface BlacklistRuleView {
  id: number;
  rule: string;
  range: string;
  hits: number;
  note: string;
  mapId: number;
  createdAt: number;
}

export interface PersistedSettings {
  version: 1;
  lastBackendHost: string;
  lastStun: string;
  lastNotifyScript: string;
  notifyScriptHistory: string[];
  mappingNameHistory: string[];
  notifyByMappingName: Record<string, string>;
  lastUsePortSniper: boolean;
  lastSniperExternalPort: string;
  uiLang: UiLang;
  updatedAt: number;
}

export interface NotifyScriptOption {
  /** 空字符串代表“自动按端口查找”。 */
  path: string;
  name: string;
  description: string;
  exists: boolean;
  valid: boolean;
  isAuto: boolean;
  selected: boolean;
  current: boolean;
  source: 'auto' | 'directory' | 'configured' | 'history' | 'missing';
  error?: string;
}

export interface NotifyScriptChoices {
  mappingId: number | null;
  mappingName: string;
  configuredPath: string;
  effectivePath: string;
  source: 'configured' | 'auto' | 'none';
  effectiveExists: boolean;
  options: NotifyScriptOption[];
}

export interface UiFieldPatch {
  lastBackendHost?: string;
  lastStun?: string;
  lastNotifyScript?: string;
  lastUsePortSniper?: boolean;
  lastSniperExternalPort?: string;
}

export interface AddMappingInput {
  protocol: Protocol;
  localPort: string;
  backendHost: string;
  backendPort: string;
  name: string;
  stun: string;
  useUpnp: boolean;
  notifyScript: string;
  btGuard: boolean;
  proxyProtocol: boolean;
  proxyV1: boolean;
  usePortSniper?: boolean;
  sniperExternalPort?: string;
}

export interface Bootstrap {
  appVersion: string;
  mappings: MappingView[];
  logs: LogEntry[];
  blacklist: BlacklistRuleView[];
  settings: PersistedSettings;
  /** 当前生效界面语言（环境变量 / 命令行覆盖时可能与 settings.uiLang 不同）。 */
  uiLang: UiLang;
  baseDir: string;
  connectionId: number | null;
}

export interface LiveState {
  now: number;
  mappings: MappingView[];
  logs: LogEntry[];
  blacklist: BlacklistRuleView[];
  connectionId: number | null;
  connections: ConnectionView[];
  settings: PersistedSettings;
  uiLang: UiLang;
}

export interface ActionResult<T = undefined> {
  ok: boolean;
  error?: string;
  value?: T;
}

export interface PortCheckResult {
  ok: boolean;
  protocol: Protocol;
  localPort: number;
  extPort?: number;
  extIp?: string;
  fromMapping?: boolean;
  error?: string;
}

export interface PortSniperWindowInfo {
  protocol: Protocol;
  stunHost: string;
  stunPort: number;
  publicIp: string;
  extPort: number;
  localPort: number;
  rttMs: number;
  blockStart: number;
  blockEnd: number;
  windowStart: number;
  windowEnd: number;
}

export interface AppApi {
  getBootstrap(): Promise<Bootstrap>;
  getLiveState(sinceLogSeq: number, connectionId: number | null): Promise<LiveState>;
  updateUiFields(patch: UiFieldPatch): Promise<PersistedSettings>;
  addMapping(input: AddMappingInput): Promise<ActionResult<number>>;
  startMapping(id: number): Promise<ActionResult>;
  stopMapping(id: number): Promise<ActionResult>;
  deleteMapping(id: number): Promise<ActionResult>;
  stopAllMappings(): Promise<ActionResult>;
  setBtGuard(id: number, enabled: boolean): Promise<ActionResult>;
  setUiLang(lang: UiLang): Promise<PersistedSettings>;
  applyNotifyScript(id: number, input: string): Promise<ActionResult>;
  getNotifyScriptChoices(mappingId: number | null): Promise<ActionResult<NotifyScriptChoices>>;
  testNotifyScript(id: number): Promise<ActionResult>;
  addBlacklistRule(rule: string): Promise<ActionResult>;
  deleteBlacklistRule(id: number): Promise<ActionResult>;
  clearBlacklist(): Promise<ActionResult>;
  clearLogs(): Promise<ActionResult>;
  checkExternalPort(port: string, protocol: Protocol): Promise<ActionResult<PortCheckResult>>;
  probePortSniperWindow(protocol: Protocol): Promise<ActionResult<PortSniperWindowInfo>>;
}
