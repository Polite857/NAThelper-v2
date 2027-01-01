import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildStunRequest, parseStunResponse, probeTcpPort, probeUdpPort, queryUdpStunOnSocket, resolveIpv4 } from '../../src/core/stun';
import { getFreeTcpPort, getFreeUdpPort, LocalStunServer } from '../helpers/test-utils';

const servers: LocalStunServer[] = []; const sockets: dgram.Socket[] = [];
afterEach(async () => { for (const s of sockets.splice(0)) { try { s.close(); } catch { /* ignore */ } } for (const s of servers.splice(0)) await s.close(); });
afterEach(() => vi.restoreAllMocks());

describe('STUN 编解码与探测', () => {
  it('Binding Request 为 20 字节 RFC 5389 消息，事务 ID 在偏移 8', () => {
    const { packet, transactionId } = buildStunRequest(); expect(packet.length).toBe(20); expect(packet.readUInt16BE(0)).toBe(0x0001); expect(packet.readUInt32BE(4)).toBe(0x2112a442);
    expect(packet.subarray(8, 20).equals(transactionId)).toBe(true);
  });
  it('解析 XOR-MAPPED-ADDRESS，校验 cookie / 类型 / 事务 ID', () => {
    const { packet, transactionId } = buildStunRequest();
    const response = Buffer.alloc(32); response.writeUInt16BE(0x0101, 0); response.writeUInt16BE(12, 2); response.writeUInt32BE(0x2112a442, 4); transactionId.copy(response, 8);
    response.writeUInt16BE(0x0020, 20); response.writeUInt16BE(8, 22); response[25] = 1; response.writeUInt16BE((40926 ^ 0x2112) & 0xffff, 26);
    response[28] = 113 ^ 0x21; response[29] = 75 ^ 0x12; response[30] = 16 ^ 0xa4; response[31] = 163 ^ 0x42;
    expect(parseStunResponse(response, transactionId)).toEqual({ address: '113.75.16.163', port: 40926 });
    expect(() => parseStunResponse(response, Buffer.alloc(12))).toThrow(/事务 ID/);
    expect(() => parseStunResponse(response.subarray(0, 8), transactionId)).toThrow(/过短/);
    void packet;
  });
  it('从指定 UDP 本地端口探测，并能在已绑定 socket 上复用查询', async () => {
    const server = await LocalStunServer.start(); servers.push(server);
    const local = await getFreeUdpPort(); const external = await probeUdpPort(local, server.host, server.port); expect(external).toEqual({ address: '127.0.0.1', port: local });
    const socket = dgram.createSocket('udp4'); sockets.push(socket); await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', () => resolve()); });
    const mapped = socket.address().port; expect(await queryUdpStunOnSocket(socket, server.host, server.port)).toEqual({ address: '127.0.0.1', port: mapped });
  });
  it('从指定 TCP 本地端口探测，外部端口应与绑定端口一致', async () => {
    const server = await LocalStunServer.start(); servers.push(server); const local = await getFreeTcpPort();
    const external = await probeTcpPort(server.host, server.port, { localPort: local });
    expect(external).toEqual({ address: '127.0.0.1', port: local }); expect(server.tcpQueries).toBeGreaterThan(0);
  });

  it('resolveIpv4 仅查询 DNS A 记录：IPv4/localhost 直通，拒绝 IPv6 与仅 AAAA', async () => {
    const lookupSpy = vi.spyOn(dns, 'lookup');
    const resolve4Spy = vi.spyOn(dns, 'resolve4').mockResolvedValue(['203.0.113.9']);
    expect(await resolveIpv4('192.0.2.7')).toBe('192.0.2.7');
    expect(await resolveIpv4('localhost')).toBe('127.0.0.1');
    expect(resolve4Spy).not.toHaveBeenCalled();
    expect(await resolveIpv4('sip.newageos.top')).toBe('203.0.113.9');
    expect(resolve4Spy).toHaveBeenCalledWith('sip.newageos.top');
    expect(lookupSpy).not.toHaveBeenCalled();
    // CNAME -> A 由 resolve4 返回的 A 记录收敛
    resolve4Spy.mockResolvedValueOnce(['198.51.100.42']);
    expect(await resolveIpv4('alias.example.net')).toBe('198.51.100.42');
    await expect(resolveIpv4('2001:db8::1')).rejects.toThrow(/IPv6/);
    await expect(resolveIpv4('[2001:db8::1]')).rejects.toThrow(/IPv6/);
    expect(resolve4Spy).toHaveBeenCalledTimes(2);
    // 仅 AAAA / 无 A 记录与解析失败都给出清晰错误
    const enodata = Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
    resolve4Spy.mockRejectedValueOnce(enodata);
    await expect(resolveIpv4('aaaa-only.example.net')).rejects.toThrow(/A 记录.*ENODATA/);
    const enotfound = Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    resolve4Spy.mockRejectedValueOnce(enotfound);
    await expect(resolveIpv4('missing.example.net')).rejects.toThrow(/A 记录.*ENOTFOUND/);
    resolve4Spy.mockResolvedValueOnce([]);
    await expect(resolveIpv4('empty.example.net')).rejects.toThrow(/A 记录/);
    vi.restoreAllMocks();
  });
});
