/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../../shared/i18n';
import type dgram from 'node:dgram';
import type net from 'node:net';
import type { LogLevel, Protocol } from '../../shared/types';
import type { StunEndpoint } from '../stun';

export const SNIPER_BLOCK_SIZE = 64;
export const SNIPER_WINDOW_SIZE = 4096;

export interface PortSniperTuning {
  localPortStart: number;
  localPortEnd: number;
  batchSize: number;
  probeTimeoutMs: number;
  tcpTimeoutMs: number;
  probeRetries: number;
  retryIntervalMs: number;
  windowCheckMs: number;
  roundAttempts: number;
  udpCooldownMs: number;
  tcpCooldownMs: number;
  randomizeLocalStart: boolean;
}

export const DEFAULT_SNIPER_TUNING: PortSniperTuning = {
  localPortStart: 10000,
  localPortEnd: 60000,
  batchSize: 8,
  probeTimeoutMs: 800,
  tcpTimeoutMs: 1500,
  probeRetries: 2,
  retryIntervalMs: 60_000,
  windowCheckMs: 500,
  roundAttempts: SNIPER_WINDOW_SIZE + 256,
  udpCooldownMs: 75_000,
  tcpCooldownMs: 1_000,
  randomizeLocalStart: true,
};

export type SniperPhase = 'idle' | 'probing' | 'searching' | 'waiting-window' | 'retry-wait' | 'locked' | 'stopped' | 'error';

export interface PortSniperProgress {
  phase: SniperPhase;
  attempts: number;
  round: number;
  publicIp?: string;
  extPort?: number;
  localPort?: number;
  windowStart?: number;
  windowEnd?: number;
  blockStart?: number;
  blockEnd?: number;
  lastError?: string;
  message?: string;
}

export interface PortSniperSessionOptions {
  protocol: Protocol;
  targetExternalPort: number;
  stunHost: string;
  stunPort: number;
  log: (text: string, level?: LogLevel) => void;
  onProgress?: (progress: PortSniperProgress) => void;
  tuning?: Partial<PortSniperTuning>;
  excludedLocalPorts?: number[];
}

export interface PortSniperHit {
  protocol: Protocol;
  targetExternalPort: number;
  localPort: number;
  endpoint: StunEndpoint;
  rttMs: number;
  /** UDP: 已绑定并持有目标 NAT 映射的 socket；调用方接管所有权。 */
  udpSocket: dgram.Socket | null;
  /** TCP: 已连接 STUN 且持有目标映射的连接；调用方须先绑定同端口 listener，再用 FIN 交接给 keeper。 */
  tcpSocket: net.Socket | null;
}

export function sniperBlockStart(port: number): number { return port - (port % SNIPER_BLOCK_SIZE); }
export function sniperWindowStart(port: number): number { return port - (port % SNIPER_WINDOW_SIZE); }

export function resolveSniperTuning(partial?: Partial<PortSniperTuning>): PortSniperTuning {
  const tuning = { ...DEFAULT_SNIPER_TUNING, ...(partial ?? {}) };
  tuning.localPortStart = Math.trunc(tuning.localPortStart); tuning.localPortEnd = Math.trunc(tuning.localPortEnd);
  if (!(1024 <= tuning.localPortStart && tuning.localPortStart <= tuning.localPortEnd && tuning.localPortEnd <= 65535)) {
    throw new Error(uiText("PortSniper 本地端口范围无效（需在 1024–65535 且起点不大于终点）"));
  }
  tuning.batchSize = Math.max(1, Math.min(64, Math.trunc(tuning.batchSize)));
  tuning.probeRetries = Math.max(1, Math.trunc(tuning.probeRetries));
  tuning.roundAttempts = Math.max(1, Math.trunc(tuning.roundAttempts));
  tuning.windowCheckMs = Math.max(0, tuning.windowCheckMs);
  tuning.retryIntervalMs = Math.max(0, tuning.retryIntervalMs);
  tuning.probeTimeoutMs = Math.max(100, tuning.probeTimeoutMs);
  tuning.tcpTimeoutMs = Math.max(100, tuning.tcpTimeoutMs);
  tuning.udpCooldownMs = Math.max(0, tuning.udpCooldownMs);
  tuning.tcpCooldownMs = Math.max(0, tuning.tcpCooldownMs);
  return tuning;
}
