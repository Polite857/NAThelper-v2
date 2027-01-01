import { describe, expect, it } from 'vitest';
import { DEFAULT_STUN_TEXT, FALLBACK_STUN_PORT } from '../../src/shared/constants';
import { intToIpv4, ipv4ToInt, isLoopbackHost, isPublicIpv4, isValidIpv4, mappingKey, normalizeBackendHost, parseEndpoint, parsePort, parseStunEndpoint, splitMappingKey } from '../../src/shared/validation';

describe('端口、端点与路由键', () => {
  it('只接受 1-65535 的完整十进制端口', () => {
    expect(parsePort('1')).toBe(1); expect(parsePort(' 443 ')).toBe(443); expect(parsePort('65535')).toBe(65535);
    for (const bad of ['', '0', '65536', '12x', '-1', '1.5', '+80', null, undefined]) expect(parsePort(bad)).toBeNull();
  });
  it('解析 STUN 的 IPv4/主机名，省略端口走 3478，显式端口与默认 STUN 域名保持生效', () => {
    expect(parseStunEndpoint('1.2.3.4:1234')).toEqual({ ok: true, value: { host: '1.2.3.4', port: 1234 } });
    expect(FALLBACK_STUN_PORT).toBe(3478);
    expect(DEFAULT_STUN_TEXT).toBe('sip.newageos.top:60887');
    expect(parseStunEndpoint('stun.example.net')).toEqual({ ok: true, value: { host: 'stun.example.net', port: 3478 } });
    expect(parseStunEndpoint('sip.newageos.top')).toEqual({ ok: true, value: { host: 'sip.newageos.top', port: 3478 } });
    expect(parseStunEndpoint(DEFAULT_STUN_TEXT)).toEqual({ ok: true, value: { host: 'sip.newageos.top', port: 60887 } });
    expect(parseStunEndpoint(' 1.2.3.4 : 3478 ')).toEqual({ ok: true, value: { host: '1.2.3.4', port: 3478 } });
    expect(parseStunEndpoint('')).toMatchObject({ ok: false });
    expect(parseStunEndpoint('2001:db8::1')).toMatchObject({ ok: false });
    expect(parseStunEndpoint('1.2.3.4:70000')).toMatchObject({ ok: false });
  });
  it('TCP/20000 与 UDP/20000 的路由键永不相等', () => {
    expect(mappingKey('tcp', 20000)).toBe('tcp:20000'); expect(mappingKey('udp', 20000)).toBe('udp:20000');
    expect(mappingKey('tcp', 20000)).not.toBe(mappingKey('udp', 20000));
    expect(splitMappingKey('tcp:20000')).toEqual({ protocol: 'tcp', port: 20000 });
    expect(splitMappingKey('udp:abc')).toBeNull();
  });
  it('服务地址编辑可空（回退 127.0.0.1）且识别回环地址', () => {
    expect(normalizeBackendHost('')).toBe('127.0.0.1'); expect(normalizeBackendHost(' 192.168.1.117 ')).toBe('192.168.1.117');
    expect(isLoopbackHost('127.0.0.1')).toBe(true); expect(isLoopbackHost('LOCALHOST')).toBe(true); expect(isLoopbackHost('192.168.1.2')).toBe(false);
  });
  it('IPv4 相互转换与公网判定', () => {
    expect(ipv4ToInt('1.2.3.4')).toBe(0x01020304); expect(intToIpv4(0x01020304)).toBe('1.2.3.4'); expect(isValidIpv4('1.2.3.4')).toBe(true); expect(isValidIpv4('1.2.3.999')).toBe(false);
    expect(isPublicIpv4('113.75.16.163')).toBe(true); expect(isPublicIpv4('100.64.26.27')).toBe(false); expect(isPublicIpv4('192.168.1.2')).toBe(false); expect(isPublicIpv4('127.0.0.1')).toBe(false);
    expect(parseEndpoint('113.75.16.163:40926')).toEqual({ address: '113.75.16.163', port: 40926 });
  });
});
