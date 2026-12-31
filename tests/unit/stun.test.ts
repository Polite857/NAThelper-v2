import dgram from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { buildStunRequest, parseStunResponse, probeTcpPort, probeUdpPort, queryUdpStunOnSocket } from '../../src/core/stun';
import { getFreeTcpPort, getFreeUdpPort, LocalStunServer } from '../helpers/test-utils';

const servers: LocalStunServer[] = []; const sockets: dgram.Socket[] = [];
afterEach(async () => { for (const s of sockets.splice(0)) { try { s.close(); } catch { /* ignore */ } } for (const s of servers.splice(0)) await s.close(); });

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
});
