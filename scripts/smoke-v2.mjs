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
const distV2 = path.join(root, 'dist-v2');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs; let lastError = null;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ': ' + lastError.message : ''}`);
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
function tempDirs() {
  try { return new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('NAThelper-v2.0.1-'))); }
  catch { return new Set(); }
}
function childNodePath(pid) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "$p = Get-CimInstance Win32_Process -Filter \"ParentProcessId = " + pid + " AND Name = 'node.exe'\"; if ($p) { $p.ExecutablePath }",
    ], { encoding: 'utf8' }).trim();
    return out || null;
  } catch { return null; }
}
function windowTitle(pid) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-Process -Id ' + pid + ').MainWindowTitle',
    ], { encoding: 'utf8' }).trim();
    return out || null;
  } catch { return null; }
}

async function runExe(exe, userData, baseDir, langEnv, args = []) {
  const debugPort = await freePort();
  const before = tempDirs();
  const env = { ...process.env, NATHELPER_USER_DATA: userData, NATHELPER_BASE_DIR: baseDir,
    NATHELPER_WEBVIEW2_ARGS: `--remote-debugging-port=${debugPort}` };
  if (langEnv) env.NATHELPER_LANG = langEnv; else delete env.NATHELPER_LANG;
  const shell = spawn(exe, args, { env, stdio: 'ignore', windowsHide: false });
  const shellExited = new Promise((resolve) => shell.on('exit', (code) => resolve(code)));
  let browser = null;
  try {
    const cdp = `http://127.0.0.1:${debugPort}`;
    await waitFor(async () => (await fetch(`${cdp}/json/version`, { signal: AbortSignal.timeout(500) })).ok, 45000, 'WebView2 CDP endpoint');
    browser = await chromium.connectOverCDP(cdp);
    const page = await waitFor(() => {
      for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) return p;
      return null;
    }, 25000, 'WebView2 page');
    await page.waitForSelector('#app-version', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('#app-version')?.textContent?.trim() === '2.0.1', null, { timeout: 15000 });
    // 每次启动都必须显示内置教程，且无「不再显示」开关；关闭后本次会话可继续操作。
    await page.waitForSelector('#startup-tutorial[open]', { timeout: 15000 });
    const tutorial = await page.evaluate(() => ({
      title: document.querySelector('#tutorial-title')?.textContent?.trim() ?? '',
      body: document.querySelector('#startup-tutorial .tutorial-body')?.textContent ?? '',
      closeBtn: !!document.querySelector('#tutorial-close'),
      persistCheckbox: document.querySelectorAll('#startup-tutorial input[type="checkbox"]').length,
      lang: document.documentElement.lang,
    }));
    if (tutorial.lang === 'en'
      ? !tutorial.title.includes('Configuration Guide for eMule / BT Applications') || !tutorial.body.includes('UDP mapping timeout on carrier NAT devices')
      : !tutorial.title.includes('eMule / BT 类软件配置说明') || !tutorial.body.includes('运营商 NAT 设备的 UDP 映射超时通常较短'))
      throw new Error('Startup tutorial text mismatch: ' + JSON.stringify(tutorial));
    if (!tutorial.closeBtn || tutorial.persistCheckbox !== 0)
      throw new Error('Startup tutorial close control missing or persistent dismiss present: ' + JSON.stringify(tutorial));
    await page.locator('#tutorial-close').click();
    await page.waitForFunction(() => !document.querySelector('#startup-tutorial')?.open, null, { timeout: 8000 });
    const newDirs = [...tempDirs()].filter((d) => !before.has(d));
    const extractDir = newDirs.length === 1 ? path.join(os.tmpdir(), newDirs[0]) : null;
    if (!extractDir || !fs.existsSync(path.join(extractDir, 'app', 'dist', 'main', 'main.js')))
      throw new Error('Extracted runtime directory not found: ' + JSON.stringify(newDirs));
    const nodeExe = childNodePath(shell.pid);
    const state = {
      pid: shell.pid,
      extractDir: newDirs[0],
      nodeExe,
      nodeInTemp: !!nodeExe && nodeExe.toLowerCase().startsWith(extractDir.toLowerCase()),
      windowTitle: windowTitle(shell.pid),
      pageTitle: await page.title(),
      htmlLang: await page.evaluate(() => document.documentElement.lang),
      tutorialShown: true,
      tutorialClosed: true,
      formTitle: await page.locator('#form-title').textContent(),
      logText: await page.locator('#logs').innerText(),
      port: new URL(page.url()).port,
    };
    return { shell, shellExited, browser, page, state, before };
  } catch (error) {
    try { shell.kill(); } catch { /* ignore */ }
    try { await browser?.close(); } catch { /* ignore */ }
    throw error;
  }
}

async function closeSession(session) {
  const { shell, shellExited, browser, page, state } = session;
  try { await page.evaluate(() => window.close()); } catch { /* ignore */ }
  const closed = await Promise.race([shellExited, sleep(8000).then(() => false)]);
  try { await browser?.close(); } catch { /* ignore */ }
  if (closed === false) { try { shell.kill(); } catch { /* ignore */ } throw new Error('Shell did not exit gracefully'); }
  await sleep(400);
  const leftover = [...tempDirs()].filter((d) => d === state.extractDir);
  return { exitCode: closed, extractDirRemoved: leftover.length === 0 };
}

async function verifyOne(file, embeddedNode) {
  const exe = path.join(distV2, file);
  if (!fs.existsSync(exe)) throw new Error('Missing EXE: ' + exe);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nathelper-v2-smoke-'));
  const userData = path.join(tmp, 'userdata'); fs.mkdirSync(userData);
  const baseDir = path.join(tmp, 'basedir'); fs.mkdirSync(baseDir);
  try {
    const first = await runExe(exe, userData, baseDir, 'zh-CN');
    const s1 = first.state;
    if (s1.htmlLang !== 'zh-CN' || !s1.pageTitle.includes('NAT 穿透映射助手') || !s1.formTitle?.includes('新建映射'))
      throw new Error('Initial zh-CN UI mismatch: ' + JSON.stringify(s1));
    if (s1.nodeInTemp !== embeddedNode) throw new Error('Node kind mismatch: ' + JSON.stringify(s1));
    if (!s1.windowTitle?.includes('NAThelper')) throw new Error('Native window title missing: ' + s1.windowTitle);
    // 切换到英文
    await first.page.locator('#lang-en').click();
    await first.page.waitForFunction(() => document.documentElement.lang === 'en', null, { timeout: 8000 });
    const enTitle = await first.page.title();
    const enForm = await first.page.locator('#form-title').textContent();
    const settings = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    if (!enTitle.includes('NAT Traversal Mapping Assistant') || !enForm?.includes('New Mapping') || settings.uiLang !== 'en')
      throw new Error('English switch failed: ' + JSON.stringify({ enTitle, enForm, uiLang: settings.uiLang }));
    // 基础映射功能（新建 UDP 映射到临时回环端口）
    await first.page.locator('#backend-port').fill(String(await freePort()));
    await first.page.locator('#add-mapping').click();
    await first.page.waitForFunction(() => document.querySelectorAll('#mapping-rows tr').length > 0, null, { timeout: 10000 });
    const rowText = await first.page.locator('#mapping-rows tr').first().innerText();
    const logEn = await first.page.locator('#logs').innerText();
    if (!logEn.includes('Added mapping') || !rowText.includes('UDP')) throw new Error('Mapping smoke failed: ' + JSON.stringify({ rowText, logEn: logEn.slice(-500) }));
    const close1 = await closeSession(first);
    if (!close1.extractDirRemoved) throw new Error('Temp extraction dir leaked after first close: ' + s1.extractDir);

    // 重启验证持久化（不设置 NATHELPER_LANG）
    const second = await runExe(exe, userData, baseDir, null);
    const s2 = second.state;
    if (s2.htmlLang !== 'en' || !s2.pageTitle.includes('NAT Traversal Mapping Assistant'))
      throw new Error('Language persistence failed after restart: ' + JSON.stringify(s2));
    // 切回简体中文并验证
    await second.page.locator('#lang-zh').click();
    await second.page.waitForFunction(() => document.documentElement.lang === 'zh-CN', null, { timeout: 8000 });
    const zhBack = await second.page.locator('#form-title').textContent();
    if (!zhBack?.includes('新建映射')) throw new Error('Switch back to zh-CN failed: ' + zhBack);
    const close2 = await closeSession(second);
    if (!close2.extractDirRemoved) throw new Error('Temp extraction dir leaked after second close: ' + s2.extractDir);
    // 命令行 --lang 覆盖（不设 NATHELPER_LANG、全新 userData）
    const cliData = path.join(tmp, 'cli-userdata'); fs.mkdirSync(cliData);
    const third = await runExe(exe, cliData, baseDir, null, ['--lang=en']);
    if (third.state.htmlLang !== 'en' || !third.state.pageTitle.includes('NAT Traversal Mapping Assistant'))
      throw new Error('CLI --lang=en override failed: ' + JSON.stringify(third.state));
    const close3 = await closeSession(third);
    if (!close3.extractDirRemoved) throw new Error('Temp extraction dir leaked after CLI close: ' + third.state.extractDir);
    return {
      file, embeddedNode, zhTitle: s1.pageTitle, enTitle, nativeTitle: s1.windowTitle,
      nodeExe: s1.nodeExe, nodeInTemp: s1.nodeInTemp,
      extractDirCreated: true, extractDirRemoved: close1.extractDirRemoved && close2.extractDirRemoved,
      startupTutorialEveryLaunch: s1.tutorialShown && s2.tutorialShown && third.state.tutorialShown,
      languageSwitchAndPersistence: true, cliLangOverride: true, mappingCreated: true,
      gracefulClose: close1.exitCode === 0 && close2.exitCode === 0 && close3.exitCode === 0,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const only = process.argv.includes('--exe') ? process.argv[process.argv.indexOf('--exe') + 1] : null;
const targets = only
  ? [{ file: only, embeddedNode: !only.includes('NoNode') }]
  : [
      { file: 'NAThelper-x64.exe', embeddedNode: true },
      { file: 'NAThelper-x86.exe', embeddedNode: true },
      { file: 'NAThelper-NoNode-x64.exe', embeddedNode: false },
      { file: 'NAThelper-NoNode-x86.exe', embeddedNode: false },
    ];
const results = [];
for (const target of targets) {
  console.log('[smoke-v2] ' + target.file);
  results.push(await verifyOne(target.file, target.embeddedNode));
}
console.log(JSON.stringify(results, null, 2));
