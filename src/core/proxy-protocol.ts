/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import { isValidIpv4 } from '../shared/validation';

const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

function ipv4Bytes(ip: string): Buffer {
  if (!isValidIpv4(ip)) throw new Error(uiText("PROXY protocol 仅支持 IPv4: {0}", { 0: ip }));
  return Buffer.from(ip.split('.').map(Number));
}

/** HAProxy PROXY protocol v2 二进制头：TCP4，28 字节。 */
export function buildProxyV2(peerIp: string, peerPort: number, localIp: string, localPort: number): Buffer {
  const header = Buffer.alloc(16);
  V2_SIGNATURE.copy(header, 0);
  header[12] = 0x21; // PROXY command
  header[13] = 0x11; // AF_INET + STREAM
  header.writeUInt16BE(12, 14);
  return Buffer.concat([header, ipv4Bytes(peerIp), ipv4Bytes(localIp), Buffer.from([(peerPort >> 8) & 255, peerPort & 255, (localPort >> 8) & 255, localPort & 255])]);
}

/** HAProxy PROXY protocol v1 文本头，以 CRLF 结尾。 */
export function buildProxyV1(peerIp: string, peerPort: number, localIp: string, localPort: number): Buffer {
  if (!isValidIpv4(peerIp) || !isValidIpv4(localIp)) throw new Error(uiText("PROXY protocol 仅支持 IPv4"));
  return Buffer.from(`PROXY TCP4 ${peerIp} ${localIp} ${peerPort} ${localPort}\r\n`, 'ascii');
}

export function buildProxyHeader(v1: boolean, peerIp: string, peerPort: number, localIp: string, localPort: number): Buffer {
  return v1 ? buildProxyV1(peerIp, peerPort, localIp, localPort) : buildProxyV2(peerIp, peerPort, localIp, localPort);
}
