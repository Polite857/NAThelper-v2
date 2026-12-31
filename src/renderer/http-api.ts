/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import type { AppApi } from '../shared/types';

/** 浏览器界面（WebView2 或普通浏览器）使用的本地 HTTP API 客户端。
 * 只与提供本页面的 127.0.0.1 服务通信；访问令牌来自启动 URL 的查询参数。 */
export function createHttpApi(): AppApi {
  const token = new URLSearchParams(window.location.search).get('token') ?? '';
  const REQUEST_TIMEOUT_MS = 15_000;
  const POLL_TIMEOUT_MS = 5_000;
  async function invoke<T>(method: string, args: unknown[], timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    let response: Response;
    try {
      response = await fetch('/api/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-NAThelper-Token': token },
        body: JSON.stringify({ method, args }),
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') throw new Error(uiText("本机 NAThelper 服务响应超时（{0} 秒）", { 0: Math.round(timeoutMs / 1000) }));
      throw new Error(uiText("无法连接本机 NAThelper 服务：{0}", { 0: error instanceof Error ? error.message : String(error) }));
    }
    let payload: { ok?: boolean; result?: T; error?: string };
    try { payload = await response.json() as { ok?: boolean; result?: T; error?: string }; }
    catch { throw new Error(uiText("NAThelper 服务响应无效（HTTP {0}）", { 0: response.status })); }
    if (!response.ok || payload.ok !== true) throw new Error(payload.error || uiText("操作失败（HTTP {0}）", { 0: response.status }));
    return payload.result as T;
  }
  return {
    getBootstrap: () => invoke('getBootstrap', []),
    getLiveState: (sinceLogSeq, connectionId) => invoke('getLiveState', [sinceLogSeq, connectionId], POLL_TIMEOUT_MS),
    updateUiFields: (patch) => invoke('updateUiFields', [patch]),
    addMapping: (input) => invoke('addMapping', [input]),
    startMapping: (id) => invoke('startMapping', [id]),
    stopMapping: (id) => invoke('stopMapping', [id]),
    deleteMapping: (id) => invoke('deleteMapping', [id]),
    stopAllMappings: () => invoke('stopAllMappings', []),
    setBtGuard: (id, enabled) => invoke('setBtGuard', [id, enabled]),
    setUiLang: (lang) => invoke('setUiLang', [lang]),
    applyNotifyScript: (id, input) => invoke('applyNotifyScript', [id, input]),
    getNotifyScriptChoices: (mappingId) => invoke('getNotifyScriptChoices', [mappingId]),
    testNotifyScript: (id) => invoke('testNotifyScript', [id]),
    addBlacklistRule: (rule) => invoke('addBlacklistRule', [rule]),
    deleteBlacklistRule: (id) => invoke('deleteBlacklistRule', [id]),
    clearBlacklist: () => invoke('clearBlacklist', []),
    clearLogs: () => invoke('clearLogs', []),
    checkExternalPort: (port, protocol) => invoke('checkExternalPort', [port, protocol]),
    probePortSniperWindow: (protocol) => invoke('probePortSniperWindow', [protocol]),
  };
}
