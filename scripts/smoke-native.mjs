/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = path.join(root, 'release', 'NAThelper', 'NAThelper.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs; let lastError = null;
  while (Date.now() < deadline) { try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; } await sleep(150); }
  throw new Error(`Timed out waiting for ${label}${lastError ? ': ' + lastError.message : ''}`);
}
async function freePort() {
  const server = net.createServer(); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port; await new Promise((resolve) => server.close(resolve)); return port;
}

const debugPort = await freePort();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nathelper-native-smoke-'));
const userData = path.join(tmp, 'userdata'); fs.mkdirSync(userData);
const env = { ...process.env, NATHELPER_USER_DATA: userData, NATHELPER_WEBVIEW2_ARGS: `--remote-debugging-port=${debugPort}` };
delete env.NATHELPER_BASE_DIR;
const shell = spawn(exe, [], { env, stdio: 'ignore', windowsHide: false });
// 退出事件可能在下面 waitFor(fetch 已关闭) 返回前就已触发：必须从 spawn 起就监听并保存，不能用 .once 晚注册。
const shellExited = new Promise((resolve) => shell.on('exit', () => resolve(true)));
let browser = null; let failed = false;
try {
  const cdp = `http://127.0.0.1:${debugPort}`;
  await waitFor(async () => { const r = await fetch(`${cdp}/json/version`); return r.ok; }, 30000, 'WebView2 CDP endpoint');
  browser = await chromium.connectOverCDP(cdp);
  const page = await waitFor(() => {
    for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) return p;
    return null;
  }, 20000, 'WebView2 page');
  await page.waitForSelector('#app-version', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#app-version')?.textContent?.trim().length > 0, null, { timeout: 15000 });
  const title = await page.title(); const version = await page.locator('#app-version').textContent();
  const host = await page.locator('#backend-host').inputValue(); const bootVisible = await page.locator('#boot-error').isVisible();
  const logText = await page.locator('#logs').innerText();
  const procJson = execFileSync('powershell.exe', ['-NoProfile', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Process -Id ${shell.pid} | Select-Object Id,MainWindowHandle,MainWindowTitle | ConvertTo-Json -Compress`], { encoding: 'utf8' }).trim();
  const proc = JSON.parse(procJson);
  fs.mkdirSync(path.join(root, 'docs', 'screenshots'), { recursive: true });
  await page.screenshot({ path: path.join(root, 'docs', 'screenshots', 'ui-native-window.png') });
  const info = {
    title, version, host, bootVisible, windowTitle: proc.MainWindowTitle, mainWindowHandle: proc.MainWindowHandle,
    nativeProcessId: shell.pid, legacyScriptDirDetected: logText.includes(`脚本目录: ${root}`),
    webView2: 'system runtime (CDP smoke only)', executable: exe, userData,
  };
  console.log(JSON.stringify(info));
  if (bootVisible || version !== '2.0.1' || host !== '127.0.0.1' || !info.legacyScriptDirDetected || !proc.MainWindowHandle) failed = true;
  const port = new URL(page.url()).port;
  await page.evaluate(() => window.close()).catch(() => undefined);
  const closeStartedAt = Date.now();
  await waitFor(async () => { try { await fetch(`http://127.0.0.1:${port}/api/invoke`, { method: 'POST', signal: AbortSignal.timeout(300) }); return false; } catch { return true; } }, 5000, 'local Node server shutdown');
  const nodeStoppedAfterMs = Date.now() - closeStartedAt;
  const closed = await Promise.race([shellExited, sleep(7000).then(() => false)]);
  if (!closed) { shell.kill(); failed = true; }
  else {
    // C# 外壳在 stdin 关闭后先等 5 秒让 Node 自行清理；1 秒内端口就释放，说明确实走了优雅清理而不是被 kill。
    const graceful = nodeStoppedAfterMs < 1000;
    console.log(JSON.stringify({ gracefulWindowClose: graceful, nodeServerStopped: true, nodeStoppedAfterMs }));
    if (!graceful) failed = true;
  }
} catch (error) {
  failed = true; console.error(error);
  try { shell.kill(); } catch { /* ignore */ }
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  try { shell.kill(); } catch { /* ignore */ }
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (failed) process.exit(1);
