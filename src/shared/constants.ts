/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
export const APP_NAME = 'NAThelper';
export const APP_VERSION = '2.0.1';
export const DEFAULT_STUN_HOST = 'sip.newageos.top';
/** 默认 STUN 服务器端口（与 DEFAULT_STUN_HOST 配套）。 */
export const DEFAULT_STUN_PORT = 60887;
/** 用户填写 STUN 地址但省略端口时的兜底端口（STUN 协议默认端口）。 */
export const FALLBACK_STUN_PORT = 3478;
export const DEFAULT_STUN_TEXT = `${DEFAULT_STUN_HOST}:${DEFAULT_STUN_PORT}`;
export const DEFAULT_BACKEND_HOST = '127.0.0.1';
export const MAX_MAPPINGS = 32;
export const MAX_UDP_SESSIONS = 96;
export const MAX_BLACK_RULES = 256;
export const NOTIFY_PORT_MIN = 1024;
export const NOTIFY_SCRIPT_MAX_BYTES = 256 * 1024;
export const LOG_MAX_CHARS = 100_000;
export const UPNP_LEASE_SECONDS = 3600;
export const UPNP_RENEW_MS = 25 * 60 * 1000;
export const UPNP_RETRY_MS = 60 * 1000;
export const TCP_KEEPALIVE_MS = 30_000;
export const UDP_KEEPALIVE_MS = 30_000;
