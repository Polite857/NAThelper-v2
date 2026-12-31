/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { APP_VERSION } from '../shared/constants';
import type { UiLang } from '../shared/i18n';
import type { AddMappingInput, Protocol, UiFieldPatch } from '../shared/types';
import type { Engine } from '../core/engine';

class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export interface AppServerOptions {
  staticDir: string;
  token?: string;
  port?: number;
  host?: string;
}

export interface AppServer {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  if (res.headersSent) { res.end(); return; }
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length; if (size > 256 * 1024) throw new HttpError(413, uiText("请求体过大"));
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, uiText("JSON 请求体无效")); }
}

export async function startAppServer(engine: Engine, options: AppServerOptions): Promise<AppServer> {
  const token = options.token ?? randomBytes(24).toString('hex');
  const staticRoot = path.resolve(options.staticDir);
  const host = options.host ?? '127.0.0.1';

  async function dispatch(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case 'getBootstrap': return engine.getBootstrap(APP_VERSION, null);
      case 'getLiveState': return engine.getLiveState(Number(args[0]) || 0, typeof args[1] === 'number' ? args[1] : null);
      case 'updateUiFields': return engine.updateUiFields((args[0] ?? {}) as UiFieldPatch);
      case 'addMapping': return engine.addMapping(args[0] as AddMappingInput);
      case 'startMapping': return engine.startMapping(Number(args[0]));
      case 'stopMapping': return engine.stopMapping(Number(args[0]));
      case 'deleteMapping': return engine.deleteMapping(Number(args[0]));
      case 'stopAllMappings': return engine.stopAllMappings();
      case 'setBtGuard': return engine.setBtGuard(Number(args[0]), Boolean(args[1]));
      case 'setUiLang': {
        const result = engine.setUiLang(args[0]);
        if (!result.ok) throw new HttpError(400, result.error ?? uiText('调用参数无效'));
        return result.value;
      }
      case 'applyNotifyScript': return engine.applyNotifyScript(Number(args[0]), String(args[1] ?? ''));
      case 'getNotifyScriptChoices': return engine.getNotifyScriptChoices(typeof args[0] === 'number' ? args[0] : null);
      case 'testNotifyScript': return engine.testNotifyScript(Number(args[0]));
      case 'addBlacklistRule': return engine.addBlacklistRule(String(args[0] ?? ''));
      case 'deleteBlacklistRule': return engine.deleteBlacklistRule(Number(args[0]));
      case 'clearBlacklist': return engine.clearBlacklist();
      case 'clearLogs': return engine.clearLogs();
      case 'checkExternalPort': return engine.checkExternalPort(String(args[0] ?? ''), (args[1] === 'tcp' ? 'tcp' : 'udp') as Protocol);
      case 'probePortSniperWindow': return engine.probePortSniperWindow(args[0] === 'tcp' ? 'tcp' : 'udp');
      default: throw new HttpError(400, uiText("未知操作: {0}", { 0: method }));
    }
  }

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    let relative: string;
    try { relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).replace(/^\/+/, ''); }
    catch { throw new HttpError(400, uiText("路径无效")); }
    const target = path.resolve(staticRoot, relative);
    if (target !== staticRoot && !target.startsWith(staticRoot + path.sep)) throw new HttpError(403, uiText("禁止访问"));
    let data: Buffer;
    try { data = await fs.readFile(target); } catch { throw new HttpError(404, uiText("文件不存在")); }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = requestUrl.pathname;
        if (pathname.startsWith('/api/')) {
          const provided = req.headers['x-nathelper-token'];
          if (typeof provided !== 'string' || !sameToken(provided, token)) throw new HttpError(401, uiText("访问令牌无效"));
          if (req.method !== 'POST' || pathname !== '/api/invoke') throw new HttpError(404, uiText("接口不存在"));
          const payload = await readJsonBody(req);
          if (!payload || typeof payload !== 'object') throw new HttpError(400, uiText("请求体无效"));
          const { method, args } = payload as { method?: unknown; args?: unknown };
          if (typeof method !== 'string' || !Array.isArray(args)) throw new HttpError(400, uiText("调用参数无效"));
          const result = await dispatch(method, args);
          sendJson(res, 200, { ok: true, result });
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, uiText("不支持的请求方法"));
        await serveStatic(req, res, pathname);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        const message = uiText(error instanceof Error ? error.message : String(error));
        if (status === 500) console.error('[NAThelper server]', error);
        sendJson(res, status, { ok: false, error: message });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen({ host, port: options.port ?? 0 }, () => { server.off('error', onError); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/?token=${token}`;
  return {
    url, token, port, async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
