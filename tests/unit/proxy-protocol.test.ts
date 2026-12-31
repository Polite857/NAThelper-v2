import { describe, expect, it } from 'vitest';
import { buildProxyHeader, buildProxyV1, buildProxyV2 } from '../../src/core/proxy-protocol';

describe('PROXY protocol 头部', () => {
  it('v1 文本头精确匹配 HAProxy 语法', () => {
    expect(buildProxyV1('106.55.38.133', 58996, '113.75.16.163', 40926).toString('ascii')).toBe('PROXY TCP4 106.55.38.133 113.75.16.163 58996 40926\r\n');
  });
  it('v2 二进制头是 28 字节 TCP4 地址块', () => {
    const header = buildProxyV2('106.55.38.133', 58996, '113.75.16.163', 40926);
    expect(header.length).toBe(28);
    expect(header.subarray(0, 12).toString('hex')).toBe('0d0a0d0a000d0a515549540a');
    expect(header[12]).toBe(0x21); expect(header[13]).toBe(0x11); expect(header.readUInt16BE(14)).toBe(12);
    expect([...header.subarray(16, 20)]).toEqual([106, 55, 38, 133]); expect([...header.subarray(20, 24)]).toEqual([113, 75, 16, 163]);
    expect(header.readUInt16BE(24)).toBe(58996); expect(header.readUInt16BE(26)).toBe(40926);
  });
  it('拒绝非 IPv4 地址', () => {
    expect(() => buildProxyHeader(true, '::1', 1, '1.1.1.1', 2)).toThrow(/IPv4/);
  });
  it('v1/v2 选择由布尔值决定', () => {
    expect(buildProxyHeader(true, '1.1.1.1', 1, '2.2.2.2', 2).toString('ascii').startsWith('PROXY TCP4 ')).toBe(true);
    expect(buildProxyHeader(false, '1.1.1.1', 1, '2.2.2.2', 2).length).toBe(28);
  });
});
