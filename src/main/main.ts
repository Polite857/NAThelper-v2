/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { getUiLang, initUiLang, onUiLangChange, uiText } from '../shared/i18n';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_VERSION, DEFAULT_STUN_TEXT } from '../shared/constants';
import { Engine } from '../core/engine';
import { LogStore } from '../core/logger';
import { SettingsStore } from '../core/settings-store';
import { startAppServer } from './web-server';

function hasNotificationContext(dir: string): boolean {
  return ['NAThelper-notify.ini', '60008.py', '8685.py'].some((name) => { try { return fs.existsSync(path.join(dir, name)); } catch { return false; } });
}

function runtimeBaseDir(): string {
  if (process.env.NATHELPER_BASE_DIR) return path.resolve(process.env.NATHELPER_BASE_DIR);
  let dir = path.resolve(__dirname);
  for (let i = 0; i < 9; i++) {
    if (hasNotificationContext(dir)) return dir;
    const parent = path.dirname(dir); if (parent === dir) break; dir = parent;
  }
  // 独立搬走的薄发布目录：app 子目录就是脚本/设置的相对根。
  return path.resolve(__dirname, '..', '..');
}

function userDataDir(): string {
  if (process.env.NATHELPER_USER_DATA) return path.resolve(process.env.NATHELPER_USER_DATA);
  return path.join(process.env.APPDATA || process.env.LOCALAPPDATA || os.homedir(), 'NAThelper');
}

async function main(): Promise<void> {
  const userData = userDataDir(); fs.mkdirSync(userData, { recursive: true });
  const logStore = new LogStore();
  const store = new SettingsStore(path.join(userData, 'settings.json'), { onError: (message) => logStore.add(message, 'warn') });
  const langFile = path.join(userData, 'ui-lang.txt');
  let fileLang = '';
  try { if (fs.existsSync(langFile)) fileLang = fs.readFileSync(langFile, 'utf8').trim(); } catch { /* ignore */ }
  initUiLang({ env: process.env.NATHELPER_LANG, args: process.argv, settings: store.get().uiLang, file: fileLang });
  onUiLangChange((lang) => { try { fs.writeFileSync(langFile, lang + '\n', 'utf8'); } catch { /* ignore */ } });
  const baseDir = runtimeBaseDir();
  const imported = store.importLegacyNotifyIni(path.join(baseDir, 'NAThelper-notify.ini'));
  const engine = new Engine({ store, baseDir, logStore });
  engine.log(uiText("NAThelper {0} 已启动（TypeScript / 本机 Node 本地服务版）", { 0: APP_VERSION }), 'success');
  engine.log(uiText("默认 STUN: {0}；配置目录: {1}；脚本目录: {2}", { 0: DEFAULT_STUN_TEXT, 1: userData, 2: baseDir }));
  if (imported > 0) engine.log(uiText("已从旧版 NAThelper-notify.ini 导入 {0} 条通知脚本映射", { 0: imported }), 'success');

  const staticDir = path.resolve(__dirname, '..', 'renderer');
  const appServer = await startAppServer(engine, { staticDir });
  let stopped = false;
  async function shutdown(code = 0): Promise<void> {
    if (stopped) return; stopped = true;
    try { await engine.shutdown(); } catch (error) { console.error(uiText("[NAThelper] 关闭清理失败:"), error); }
    try { await appServer.close(); } catch { /* ignore */ }
    process.exit(code);
  }
  process.on('SIGINT', () => { void shutdown(0); });
  process.on('SIGTERM', () => { void shutdown(0); });
  // GUI 外壳关闭时它的 stdin 管道会断开；以此作为退出信号，避免留下后台 node 进程。
  if (!process.argv.includes('--no-stdin-watch')) {
    process.stdin.resume();
    process.stdin.on('end', () => { void shutdown(0); });
    process.stdin.on('error', () => undefined);
  }
  // 供原生 WebView2 外壳与自动化测试读取的机器可读就绪行（stdout 只输出这一行）。
  process.stdout.write(`NAThelper_READY ${JSON.stringify({ url: appServer.url, port: appServer.port, lang: getUiLang() })}\n`);
  if (!process.argv.includes('--shell')) process.stdout.write(uiText("NAThelper 本地服务已就绪；窗口关闭或 Ctrl+C 会停止全部映射。\n"));
}

main().catch((error) => {
  console.error(uiText("[NAThelper] 启动失败:"), error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
