/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../../shared/i18n';
import type { PortSniperWindowInfo, Protocol } from '../../shared/types';
import { probeTcpPort, probeUdpPort } from '../stun';
import { LocalPortPool } from './port-pool';
import { resolveSniperTuning, SNIPER_BLOCK_SIZE, SNIPER_WINDOW_SIZE, sniperBlockStart, sniperWindowStart, type PortSniperTuning } from './types';

export interface ProbeSniperWindowOptions {
  protocol: Protocol;
  stunHost: string;
  stunPort: number;
  tuning?: Partial<PortSniperTuning>;
  excludedLocalPorts?: number[];
}

/** “探测窗口”入口：用一次随机本地端口的 STUN 查询得到当前公网出口、64 端口块与 4096 端口窗口。 */
export async function probeSniperWindow(options: ProbeSniperWindowOptions): Promise<PortSniperWindowInfo> {
  const tuning = resolveSniperTuning({ ...options.tuning, probeTimeoutMs: 1400 });
  const pool = new LocalPortPool(tuning.localPortStart, tuning.localPortEnd, 0, tuning.randomizeLocalStart);
  for (const port of options.excludedLocalPorts ?? []) pool.block(port);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 16; attempt++) {
    const got = pool.acquire();
    if (got.port === null) break;
    const port = got.port;
    const started = Date.now();
    try {
      const endpoint = options.protocol === 'udp'
        ? await probeUdpPort(port, options.stunHost, options.stunPort)
        : await probeTcpPort(options.stunHost, options.stunPort, { localPort: port, timeoutMs: tuning.tcpTimeoutMs });
      const block = sniperBlockStart(endpoint.port);
      const windowStart = sniperWindowStart(endpoint.port);
      return {
        protocol: options.protocol, stunHost: options.stunHost, stunPort: options.stunPort,
        publicIp: endpoint.address, extPort: endpoint.port, localPort: port, rttMs: Date.now() - started,
        blockStart: block, blockEnd: block + SNIPER_BLOCK_SIZE - 1, windowStart, windowEnd: windowStart + SNIPER_WINDOW_SIZE - 1,
      };
    } catch (error) {
      lastError = error;
      pool.block(port);
    }
  }
  throw new Error(uiText("PortSniper 窗口探测失败：{0}", { 0: lastError instanceof Error ? lastError.message : uiText("无可用本地端口") }));
}
