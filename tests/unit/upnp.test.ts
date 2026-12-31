import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { UpnpManager, parseIgdDescription } from '../../src/core/upnp';
import { findXmlText } from '../../src/core/xml';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

describe('UPnP IGD 描述与 SOAP 流程', () => {
  it('解析带命名空间的 IGD 描述，优先选择 WANIPConnection 并正确解析 controlURL', () => {
    const xml = [
      '<root xmlns="urn:schemas-upnp-org:device-1-0"><device>',
      '<friendlyName>Test Gateway</friendlyName><serviceList>',
      '<service><serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>/pppctl</controlURL></service>',
      '<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType><controlURL>/ipctl</controlURL></service>',
      '</serviceList></device></root>',
    ].join('');
    const gw = parseIgdDescription(xml, 'http://192.168.1.3:1900/desc.xml');
    expect(gw.friendlyName).toBe('Test Gateway'); expect(gw.controlUrl).toBe('http://192.168.1.3:1900/ipctl');
    expect(gw.serviceType).toBe('urn:schemas-upnp-org:service:WANIPConnection:2');
    expect(() => parseIgdDescription('<root><friendlyName>x</friendlyName></root>', 'http://127.0.0.1/x')).toThrow(/WANIPConnection/);
  });
  it('XML 文本支持实体与 CDATA', () => {
    expect(findXmlText('<root><NewInternalPort><![CDATA[60008]]></NewInternalPort></root>', 'NewInternalPort')).toBe('60008');
    expect(findXmlText('<root><friendlyName>A &amp; B</friendlyName></root>', 'friendlyName')).toBe('A & B');
  });

  it('通过 SOAP AddPortMapping -> 回读校验 -> DeletePortMapping，并缓存网关发现结果', async () => {
    const actions: string[] = []; const sent: Record<string, string>[] = []; let mapped: Record<string, string> | null = null;
    const service = 'urn:schemas-upnp-org:service:WANIPConnection:1';
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []; req.on('data', (c: Buffer) => chunks.push(c)); req.on('end', () => {
        if (req.method === 'GET' && req.url === '/rootDesc.xml') {
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end(`<?xml version="1.0"?><root><device><friendlyName>Fake Gateway</friendlyName><serviceList><service><serviceType>${service}</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></root>`); return;
        }
        if (req.method === 'POST' && req.url === '/ctl') {
          const body = Buffer.concat(chunks).toString('utf8'); const action = (req.headers.soapaction ?? '').toString().split('#').pop()?.replace(/"/g, '') ?? '';
          actions.push(action); let inner = '';
          if (action === 'GetExternalIPAddress') inner = '<NewExternalIPAddress>113.75.16.163</NewExternalIPAddress>';
          else if (action === 'AddPortMapping') {
            mapped = { port: findXmlText(body, 'NewInternalPort') ?? '', client: findXmlText(body, 'NewInternalClient') ?? '', proto: findXmlText(body, 'NewProtocol') ?? '', desc: findXmlText(body, 'NewPortMappingDescription') ?? '', lease: findXmlText(body, 'NewLeaseDuration') ?? '' };
            sent.push({ ...mapped });
          } else if (action === 'GetSpecificPortMappingEntry') {
            if (!mapped) { res.writeHead(500, { 'Content-Type': 'text/xml' }); res.end('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>714</errorCode><errorDescription>NoSuchEntryInArray</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>'); return; }
            inner = `<NewInternalPort>${mapped.port}</NewInternalPort><NewInternalClient>${mapped.client}</NewInternalClient><NewEnabled>1</NewEnabled>`;
          } else if (action === 'DeletePortMapping') mapped = null;
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="${service}">${inner}</u:${action}Response></s:Body></s:Envelope>`); return;
        }
        res.writeHead(404); res.end();
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port; const descriptionUrl = `http://127.0.0.1:${port}/rootDesc.xml`;
    let discoveries = 0;
    const manager = new UpnpManager({ discoverLocation: async () => { discoveries++; return descriptionUrl; }, localAddressProvider: async () => '127.0.0.1', gatewayCacheMs: 60_000 });
    const result = await manager.mapPort('tcp', 23456);
    expect(result.externalIp).toBe('113.75.16.163'); expect(result.externalPort).toBe(23456); expect(result.gateway.controlUrl).toContain('/ctl');
    expect(actions.slice(0, 3)).toEqual(['GetExternalIPAddress', 'AddPortMapping', 'GetSpecificPortMappingEntry']);
    expect(sent[0]).toEqual({ port: '23456', client: '127.0.0.1', proto: 'TCP', desc: 'NAThelper', lease: '3600' });
    expect(discoveries).toBe(1);
    const udp = await manager.mapPort('udp', 23457); expect(udp.externalPort).toBe(23457); expect(discoveries).toBe(1);
    expect(sent[1]).toMatchObject({ port: '23457', proto: 'UDP' });
    await manager.deletePort('udp', 23457); expect(actions).toContain('DeletePortMapping'); expect(mapped).toBeNull();
  });

  it('发现失败后按 failureCache 缓存，避免每个映射重复等待超时', async () => {
    let calls = 0; const manager = new UpnpManager({ discoverLocation: async () => { calls++; throw new Error('SSDP 测试失败'); }, failureCacheMs: 60_000 });
    await expect(manager.ensureGateway()).rejects.toThrow('SSDP 测试失败'); await expect(manager.ensureGateway()).rejects.toThrow('SSDP 测试失败');
    expect(calls).toBe(1);
  });

  it('mapPort 的 AbortSignal 能立即取消在途 SOAP 请求（不等 5 秒 HTTP timeout）', async () => {
    const service = 'urn:schemas-upnp-org:service:WANIPConnection:1';
    let sawPost!: () => void; const postReached = new Promise<void>((resolve) => { sawPost = resolve; });
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/rootDesc.xml') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(`<?xml version="1.0"?><root><device><friendlyName>ABORT Gateway</friendlyName><serviceList><service><serviceType>${service}</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></root>`);
        return;
      }
      if (req.method === 'POST' && req.url === '/ctl') { req.resume(); req.on('end', () => sawPost()); return; /* never respond */ }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }));
    const port = (server.address() as AddressInfo).port;
    const manager = new UpnpManager({ discoverLocation: async () => `http://127.0.0.1:${port}/rootDesc.xml`, localAddressProvider: async () => '127.0.0.1', gatewayCacheMs: 60_000 });
    const controller = new AbortController();
    const pending = manager.mapPort('udp', 24000, controller.signal);
    await postReached;
    const started = Date.now();
    controller.abort();
    await expect(pending).rejects.toThrow(/取消|abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

});
