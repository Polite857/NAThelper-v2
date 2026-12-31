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
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (error) { lastError = error; } await sleep(200); }
  throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''));
}
async function freePort() { const s = net.createServer(); await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve); }); const p = s.address().port; await new Promise((resolve) => s.close(resolve)); return p; }
function ps(script) {
  const enc = Buffer.from('[Console]::OutputEncoding=[Text.Encoding]::UTF8\n' + script, 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { encoding: 'utf8', timeout: 60000, maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}
const UIA_HEAD = "Add-Type -AssemblyName UIAutomationClient\nAdd-Type -AssemblyName UIAutomationTypes\n$root=[Windows.Automation.AutomationElement]::RootElement\n$c=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ClassNameProperty,'Shell_TrayWnd')\n$tray=$root.FindFirst([Windows.Automation.TreeScope]::Children,$c)\n";
function taskbarAndTrayState() {
  const out = ps(UIA_HEAD + "$out=@()\nif($tray -ne $null){\n $all=$tray.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)\n for($i=0;$i -lt $all.Count;$i++){\n  $e=$all.Item($i); $n=$e.Current.Name; $cn=$e.Current.ClassName; $ct=$e.Current.ControlType.ProgrammaticName\n  if($n -match 'NAThelper' -and ($cn -match 'TaskListButton' -or $cn -eq 'SystemTray.NormalButton')){\n   $kind='tray'; if($cn -match 'TaskListButton'){ $kind='taskbar' }\n   $pats=@(); foreach($p in $e.GetSupportedPatterns()){ $pats+=$p.ProgrammaticName }\n   $out += [pscustomobject]@{ kind=$kind; name=$n; cls=$cn; patterns=($pats -join ','); hwnd=$e.Current.NativeWindowHandle }\n  }\n }\n}\nif($out.Count -eq 0){ '[]' } else { $out | ConvertTo-Json -Compress -Depth 3 }\n");
  if (!out) return [];
  const parsed = JSON.parse(out); return Array.isArray(parsed) ? parsed : [parsed];
}
function windowVisible(hwnd) { return ps("Add-Type @'\nusing System; using System.Runtime.InteropServices;\npublic static class W32V { [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr hWnd); }\n'@\n[W32V]::IsWindowVisible([IntPtr]" + hwnd + ")\n").trim().toLowerCase() === 'true'; }
function minimizeWindow(hwnd) { return ps("Add-Type @'\nusing System; using System.Runtime.InteropServices;\npublic static class W32M { [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); }\n'@\n[W32M]::ShowWindow([IntPtr]" + hwnd + ", 6)\n").trim(); }
function invokeTrayIcon() {
  const out = ps(UIA_HEAD + "$target=$null\nif($tray -ne $null){\n $all=$tray.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)\n for($i=0;$i -lt $all.Count;$i++){\n  $e=$all.Item($i)\n  if($e.Current.ClassName -eq 'SystemTray.NormalButton' -and $e.Current.Name -match 'NAThelper'){ $target=$e; break }\n }\n}\nif($target -eq $null){ 'NOTFOUND'; exit 1 }\n$pat=$target.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)\n$pat.Invoke()\n'INVOKED'\n");
  return out;
}
function webviewInfo() {
  const out = ps("$p=@(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -match 'NAThelper' }); $p.Count; $p | ForEach-Object { $_.ProcessId.ToString() + ':' + $_.ParentProcessId.ToString() }");
  const lines = out.split(/\r?\n/).filter(Boolean);
  return { count: Number(lines[0] || 0), pids: lines.slice(1) };
}
function nodePidOf(shellPid) {
  const out = ps("$p=@(Get-CimInstance Win32_Process -Filter \"ParentProcessId=" + shellPid + "\" | Where-Object { $_.Name -eq 'node.exe' }); if($p.Count -gt 0){ $p[0].ProcessId } else { '' }");
  return out.trim();
}

const debugPort = await freePort();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nathelper-tray-smoke-'));
const userData = path.join(tmp, 'userdata'); fs.mkdirSync(userData);
const scriptsDir = path.join(tmp, 'scripts'); fs.mkdirSync(scriptsDir);
const env = { ...process.env, NATHELPER_USER_DATA: userData, NATHELPER_BASE_DIR: scriptsDir, NATHELPER_WEBVIEW2_ARGS: '--remote-debugging-port=' + debugPort };
const shell = spawn(exe, [], { env, stdio: 'ignore', windowsHide: false });
let failed = false;
let page = null;
let shellPid = shell.pid;
const cdp = 'http://127.0.0.1:' + debugPort;
try {
  await waitFor(async () => { const r = await fetch(cdp + '/json/version'); return r.ok; }, 30000, 'initial CDP endpoint');
  let browser = await chromium.connectOverCDP(cdp);
  page = await waitFor(() => { for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) return p; return null; }, 15000, 'initial WebView2 page');
  await page.waitForSelector('#app-version', { timeout: 15000 });
  await page.waitForFunction(() => (document.querySelector('#app-version')?.textContent ?? '').trim().length > 0, null, { timeout: 15000 });

  const hwnd = Number(ps('(Get-Process -Id ' + shellPid + ').MainWindowHandle'));
  if (!hwnd) throw new Error('main window handle not found');
  const baselineWebviews = webviewInfo();
  const baselineNode = nodePidOf(shellPid);
  console.log(JSON.stringify({ phase: 'start', shellPid, nodePid: baselineNode, hwnd, webviewCount: baselineWebviews.count, taskbar: taskbarAndTrayState().map((x) => x.kind), visible: windowVisible(hwnd) }));
  if (baselineWebviews.count === 0) throw new Error('no WebView2 processes before minimize');

  for (let round = 1; round <= 3; round++) {
    minimizeWindow(hwnd);
    await waitFor(() => !windowVisible(hwnd), 5000, 'window hidden after minimize ' + round);
    await waitFor(() => webviewInfo().count === 0, 10000, 'WebView2 processes released on minimize ' + round);
    await waitFor(() => taskbarAndTrayState().some((x) => x.kind === 'tray'), 6000, 'tray icon appears after minimize ' + round);
    const afterMin = taskbarAndTrayState();
    const tray = afterMin.filter((x) => x.kind === 'tray');
    const taskbar = afterMin.filter((x) => x.kind === 'taskbar');
    console.log(JSON.stringify({ round, phase: 'minimized', visible: windowVisible(hwnd), webviewCount: webviewInfo().count, nodePid: nodePidOf(shellPid), tray: tray.map((x) => x.name), taskbarNAThelper: taskbar.length, cdpAlive: await (async () => { try { const r = await fetch(cdp + '/json/version', { signal: AbortSignal.timeout(500) }); return r.ok; } catch { return false; } })() }));
    if (tray.length === 0) throw new Error('tray icon missing after minimize ' + round);
    if (taskbar.length !== 0) throw new Error('taskbar icon still present after minimize ' + round);

    const invoked = invokeTrayIcon();
    if (invoked.indexOf('INVOKED') < 0) throw new Error('could not invoke tray icon: ' + invoked);
    await waitFor(() => windowVisible(hwnd), 8000, 'window visible after tray restore ' + round);
    await waitFor(async () => { try { const r = await fetch(cdp + '/json/version', { signal: AbortSignal.timeout(1000) }); return r.ok; } catch { return false; } }, 15000, 'CDP after restore ' + round);
    browser = await chromium.connectOverCDP(cdp);
    page = await waitFor(() => { for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) return p; return null; }, 15000, 'restored WebView2 page ' + round);
    await page.waitForSelector('#app-version', { timeout: 15000 });
    await page.waitForFunction(() => (document.querySelector('#app-version')?.textContent ?? '').trim().length > 0, null, { timeout: 15000 });
    const state = await page.evaluate(() => ({ version: document.querySelector('#app-version')?.textContent?.trim(), boot: !document.querySelector('#boot-error')?.hidden, host: document.querySelector('#backend-host')?.value, rows: document.querySelectorAll('#mapping-rows tr').length, title: document.title }));
    const afterRestore = webviewInfo();
    console.log(JSON.stringify({ round, phase: 'restored', visible: windowVisible(hwnd), webviewCount: afterRestore.count, nodePid: nodePidOf(shellPid), page: state }));
    if (state.boot || !state.version || state.host !== '127.0.0.1') throw new Error('restored page not healthy: ' + JSON.stringify(state));
    if (!baselineNode || nodePidOf(shellPid) !== baselineNode) throw new Error('node backend pid changed across tray cycle');
    if (afterRestore.count === 0) throw new Error('WebView2 process not recreated after restore');
    const afterRestoreState = taskbarAndTrayState();
    if (!afterRestoreState.some((x) => x.kind === 'taskbar')) throw new Error('taskbar button not restored');
    if (afterRestoreState.some((x) => x.kind === 'tray')) console.log(JSON.stringify({ round, note: 'tray icon still in tree after restore (will be checked after exit)' }));
  }

  // 恢复后页面“正常可用”：通过页面 token 调用本机 API 得到 ok 的 bootstrap。
  const apiOk = await page.evaluate(async () => { const token = new URLSearchParams(location.search).get('token') ?? ''; const r = await fetch('/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-NAThelper-Token': token }, body: JSON.stringify({ method: 'getBootstrap', args: [] }) }); const j = await r.json(); return j.ok === true; });
  console.log(JSON.stringify({ phase: 'post-restore-api', apiOk }));
  if (!apiOk) throw new Error('API not usable after restore');

  // “真正退出”：页面 window.close() 走 WindowCloseRequested -> Close() -> FormClosing 退出（等同点 X）。
  await page.evaluate(() => window.close()).catch(() => undefined);
  const exited = await Promise.race([new Promise((resolve) => shell.once('exit', () => resolve(true))), sleep(9000).then(() => false)]);
  if (!exited) throw new Error('shell did not exit after window.close');
  await waitFor(() => webviewInfo().count === 0, 8000, 'WebView2 processes gone after exit');
  await waitFor(() => !nodePidOf(shellPid) || true, 1000, 'noop');
  const afterExit = taskbarAndTrayState();
  console.log(JSON.stringify({ phase: 'exited', exitCode: shell.exitCode, webviewCount: webviewInfo().count, trayOrTaskbar: afterExit.map((x) => x.kind), nodeStillAlive: !!nodePidOf(shellPid) }));
  if (afterExit.length !== 0) throw new Error('tray/taskbar NAThelper entry still present after exit: ' + JSON.stringify(afterExit));
} catch (error) {
  failed = true; console.error(error);
  try { execFileSync('taskkill.exe', ['/PID', String(shellPid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
} finally {
  try { shell.kill(); } catch { /* ignore */ }
  await sleep(400);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
if (failed) process.exit(1);
