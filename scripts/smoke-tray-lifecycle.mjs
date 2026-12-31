/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = process.env.NATHELPER_SMOKE_EXE || path.join(root, 'release', 'NAThelper', 'NAThelper.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs; let lastError = null;
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (error) { lastError = error; } await sleep(150); }
  throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''));
}
async function freePort(kind = 'tcp') {
  if (kind === 'udp') { const s = dgram.createSocket('udp4'); await new Promise((res, rej) => { s.once('error', rej); s.bind(0, '127.0.0.1', res); }); const p = s.address().port; await new Promise((res) => s.close(res)); return p; }
  const s = net.createServer(); await new Promise((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.1', res); }); const p = s.address().port; await new Promise((res) => s.close(res)); return p;
}
function ps(script) {
  const enc = Buffer.from('[Console]::OutputEncoding=[Text.Encoding]::UTF8\n' + script, 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { encoding: 'utf8', timeout: 60000, maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}
const UIA_HEAD = "Add-Type -AssemblyName UIAutomationClient\nAdd-Type -AssemblyName UIAutomationTypes\n$root=[Windows.Automation.AutomationElement]::RootElement\n$c=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ClassNameProperty,'Shell_TrayWnd')\n$tray=$root.FindFirst([Windows.Automation.TreeScope]::Children,$c)\n";
function trayState() {
  const out = ps(UIA_HEAD + "$out=@()\nif($tray -ne $null){\n $all=$tray.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)\n for($i=0;$i -lt $all.Count;$i++){\n  $e=$all.Item($i); $n=$e.Current.Name; $cn=$e.Current.ClassName\n  if($n -match 'NAThelper' -and ($cn -match 'TaskListButton' -or $cn -eq 'SystemTray.NormalButton')){\n   $kind='tray'; if($cn -match 'TaskListButton'){ $kind='taskbar' }\n   $out += [pscustomobject]@{ kind=$kind; name=$n; cls=$cn; hwnd=$e.Current.NativeWindowHandle }\n  }\n }\n}\nif($out.Count -eq 0){ '[]' } else { $out | ConvertTo-Json -Compress -Depth 3 }\n");
  if (!out) return [];
  const parsed = JSON.parse(out); return Array.isArray(parsed) ? parsed : [parsed];
}
function invokeTrayLabel(label) {
  const needle = label.replace(/'/g, "''");
  return ps(UIA_HEAD + "$cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button)\n$all=$root.FindAll([Windows.Automation.TreeScope]::Descendants,$cond)\n$target=$null\nfor($i=0;$i -lt $all.Count;$i++){\n $e=$all.Item($i)\n if($e.Current.Name -like '*" + needle + "*'){ $target=$e; break }\n}\nif($target -eq $null){ 'NOTFOUND'; exit 1 }\n$pat=$target.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)\n$pat.Invoke()\n'INVOKED'\n");
}

function labeledTrayItems(label) {
  const needle = label.replace(/'/g, "''");
  const out = ps(UIA_HEAD + "$cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button)\n$all=$root.FindAll([Windows.Automation.TreeScope]::Descendants,$cond)\n$out=@()\nfor($i=0;$i -lt $all.Count;$i++){\n $e=$all.Item($i); $n=$e.Current.Name; $cn=$e.Current.ClassName\n if($n -like '*" + needle + "*'){\n  $kind='tray'; if($cn -match 'TaskListButton'){ $kind='taskbar' }\n  $out += [pscustomobject]@{ kind=$kind; name=$n; cls=$cn; hwnd=$e.Current.NativeWindowHandle }\n }\n}\nif($out.Count -eq 0){ '[]' } else { $out | ConvertTo-Json -Compress -Depth 3 }\n");
  if (!out) return [];
  const parsed = JSON.parse(out); return Array.isArray(parsed) ? parsed : [parsed];
}

function openHiddenTrayIcons() {
  return ps(UIA_HEAD + "$cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button)\n$all=$root.FindAll([Windows.Automation.TreeScope]::Descendants,$cond)\n$target=$null\nfor($i=0;$i -lt $all.Count;$i++){\n $e=$all.Item($i)\n if($e.Current.AutomationId -eq 'SystemTrayIcon' -and $e.Current.Name -match '隐藏|Hidden|hidden'){ $target=$e; break }\n}\nif($target -eq $null){ 'NOTFOUND'; exit 1 }\n$pat=$target.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)\n$pat.Invoke()\n'INVOKED'\n");
}
async function ensureLabelTrayVisible(label) {
  if (labeledTrayItems(label).some((x) => x.kind === 'tray')) return;
  const opened = openHiddenTrayIcons();
  if (!opened.includes('INVOKED')) throw new Error('could not open hidden tray icons: ' + opened);
  await sleep(700);
  await waitFor(() => labeledTrayItems(label).some((x) => x.kind === 'tray'), 5000, 'new tray icon in overflow for ' + label);
}
function windowState(hwnd) {
  const out = ps("Add-Type @'\nusing System; using System.Runtime.InteropServices;\npublic static class WState { [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; } [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r); }\n'@\n$h=[IntPtr]" + hwnd + "\n$r=New-Object WState+RECT\n[WState]::GetWindowRect($h,[ref]$r) | Out-Null\n[pscustomobject]@{visible=[WState]::IsWindowVisible($h); iconic=[WState]::IsIconic($h); left=$r.L; top=$r.T; right=$r.R; bottom=$r.B} | ConvertTo-Json -Compress\n");
  const s = JSON.parse(out); return { ...s, width: s.right - s.left, height: s.bottom - s.top };
}
function minimizeWindow(hwnd) {
  return ps("Add-Type @'\nusing System; using System.Runtime.InteropServices;\npublic static class WMin { [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int n); }\n'@\n[WMin]::ShowWindow([IntPtr]" + hwnd + ", 6)\n").trim();
}
function webviewInfo(debugPort) {
  const p = String(debugPort);
  const out = ps("$p=@(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -match 'remote-debugging-port=" + p + "' }); $p.Count; $p | ForEach-Object { $_.CommandLine -match '--embedded-browser-webview=1' | ForEach-Object { 'BROWSER:' + $_.ToString() } }");
  const lines = out.split(/\r?\n/).filter(Boolean);
  return { count: Number(lines[0] || 0), browsers: lines.filter((x) => x === 'BROWSER:True' || x === 'BROWSER:False').filter((x) => x === 'BROWSER:True').length };
}
function nodePidOf(shellPid) {
  const out = ps("$p=@(Get-CimInstance Win32_Process -Filter \"ParentProcessId=" + shellPid + "\" | Where-Object { $_.Name -eq 'node.exe' }); if($p.Count -gt 0){ $p[0].ProcessId } else { '' }");
  return out.trim();
}
function buildBindingResponse(request, mappedPort) {
  if (request.length < 20) return null;
  const tid = request.subarray(8, 20); const out = Buffer.alloc(32);
  out.writeUInt16BE(0x0101, 0); out.writeUInt16BE(12, 2); out.writeUInt32BE(0x2112a442, 4); tid.copy(out, 8);
  out.writeUInt16BE(0x0020, 20); out.writeUInt16BE(8, 22); out[24] = 0; out[25] = 1;
  out.writeUInt16BE((mappedPort ^ 0x2112) & 0xffff, 26);
  const ip = [127, 0, 0, 1]; out[28] = ip[0] ^ 0x21; out[29] = ip[1] ^ 0x12; out[30] = ip[2] ^ 0xa4; out[31] = ip[3] ^ 0x42;
  return out;
}
function udpRoundTrip(port, payload, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4'); const timer = setTimeout(() => { client.close(); reject(new Error('UDP echo timeout')); }, timeoutMs);
    client.once('error', (error) => { clearTimeout(timer); try { client.close(); } catch { /* ignore */ } reject(error); });
    client.on('message', (msg) => { clearTimeout(timer); client.close(); resolve(msg.toString('utf8')); });
    client.send(payload, port, '127.0.0.1');
  });
}

const debugPort = await freePort('tcp');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nathelper-tray-life-'));
const userData = path.join(tmp, 'userdata'); fs.mkdirSync(userData);
const scriptsDir = path.join(tmp, 'scripts'); fs.mkdirSync(scriptsDir);
const label = 'smoke-' + process.pid.toString(36) + '-' + Date.now().toString(36);
const env = { ...process.env, NATHELPER_USER_DATA: userData, NATHELPER_BASE_DIR: scriptsDir, NATHELPER_WEBVIEW2_ARGS: '--remote-debugging-port=' + debugPort, NATHELPER_TRAY_LABEL: label };
const stun = dgram.createSocket('udp4');
await new Promise((res, rej) => { stun.once('error', rej); stun.bind(0, '127.0.0.1', res); });
stun.on('message', (msg, rinfo) => { const reply = buildBindingResponse(msg, rinfo.port); if (reply) stun.send(reply, rinfo.port, rinfo.address); });
const stunPort = stun.address().port;
const echo = dgram.createSocket('udp4');
await new Promise((res, rej) => { echo.once('error', rej); echo.bind(0, '127.0.0.1', res); });
echo.on('message', (msg, rinfo) => echo.send(Buffer.concat([Buffer.from('echo:'), msg]), rinfo.port, rinfo.address));
const echoPort = echo.address().port;
const localPort = await freePort('udp');

let shell = null; let browser = null; let page = null; let failed = false;
let shellPid = null; let baselineNode = ''; let hwnd = 0; let baselineWebview = { count: 0, browsers: 0 };
try {
  shell = spawn(exe, [], { env, stdio: 'ignore', windowsHide: false });
  shellPid = shell.pid;
  const cdp = 'http://127.0.0.1:' + debugPort;
  await waitFor(async () => { const r = await fetch(cdp + '/json/version'); return r.ok; }, 30000, 'initial CDP endpoint');
  browser = await chromium.connectOverCDP(cdp);
  page = await waitFor(() => { for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) return p; return null; }, 15000, 'initial WebView2 page');
  await page.waitForSelector('#app-version', { timeout: 15000 });
  await page.waitForFunction(() => (document.querySelector('#app-version')?.textContent ?? '').trim().length > 0, null, { timeout: 15000 });
  const appUrl = new URL(page.url()); const token = appUrl.searchParams.get('token') ?? ''; const origin = appUrl.origin;
  async function apiCall(method, args) { const r = await fetch(origin + '/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-NAThelper-Token': token }, body: JSON.stringify({ method, args }) }); return await r.json(); }
  async function getMapping() { const r = await apiCall('getLiveState', [0, null]); return r.result?.mappings?.[0]; }

  baselineWebview = webviewInfo(debugPort); baselineNode = nodePidOf(shellPid);
  if (!baselineNode) throw new Error('node child not found');
  if (baselineWebview.count === 0) throw new Error('no WebView2 processes before minimize');
  hwnd = Number(ps('(Get-Process -Id ' + shellPid + ').MainWindowHandle').trim());
  if (!hwnd) throw new Error('main window handle not found');
  const initialWin = windowState(hwnd);
  console.log(JSON.stringify({ phase: 'start', shellPid, nodePid: baselineNode, hwnd, webview: baselineWebview, win: initialWin, label }));
  if (!initialWin.visible || initialWin.iconic || initialWin.width < 500) throw new Error('initial window not normally visible: ' + JSON.stringify(initialWin));

  const add = await apiCall('addMapping', [{ protocol: 'udp', localPort: String(localPort), backendHost: '127.0.0.1', backendPort: String(echoPort), name: 'tray-smoke', stun: '127.0.0.1:' + stunPort, useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false, usePortSniper: false, sniperExternalPort: '' }]);
  if (!add.ok || !add.result?.ok) throw new Error('addMapping failed: ' + JSON.stringify(add));
  await waitFor(async () => { const m = await getMapping(); return m?.mappingReady && m.statusKind === 'running'; }, 6000, 'mapping ready before tray');
  if (await udpRoundTrip(localPort, 'before') !== 'echo:before') throw new Error('UDP forwarding failed before tray');
  console.log(JSON.stringify({ phase: 'forward-before', localPort, reply: 'echo:before' }));

  for (let round = 1; round <= 3; round++) {
    minimizeWindow(hwnd);
    await waitFor(() => { const s = windowState(hwnd); return !s.visible; }, 5000, 'window hidden after minimize ' + round);
    await waitFor(() => webviewInfo(debugPort).count === 0, 10000, 'WebView2 released on minimize ' + round);
    try { await waitFor(() => labeledTrayItems(label).some((x) => x.kind === 'tray'), 1200, 'new tray icon appears directly ' + round); }
    catch { console.log('new tray icon not in visible area; opening overflow'); await ensureLabelTrayVisible(label); }
    const afterMin = trayState();
    console.log(JSON.stringify({ round, phase: 'minimized', visible: windowState(hwnd).visible, iconic: windowState(hwnd).iconic, webview: webviewInfo(debugPort), nodePid: nodePidOf(shellPid), trayOur: labeledTrayItems(label).length, taskbarNAThelper: afterMin.filter((x) => x.kind === 'taskbar').length }));
    if (labeledTrayItems(label).some((x) => x.kind === 'tray') === false) throw new Error('tray label missing after minimize');
    if (nodePidOf(shellPid) !== baselineNode) throw new Error('node backend pid changed on minimize');
    // WebView 已释放、CDP 应不可用；但 Node HTTP/Engine 必须继续，udp 转发必须仍然成功。
    let cdpAlive = false; try { const r = await fetch(cdp + '/json/version', { signal: AbortSignal.timeout(500) }); cdpAlive = r.ok; } catch { /* expected */ }
    if (cdpAlive) throw new Error('CDP still alive after WebView should be disposed');
    const inTrayMapping = await getMapping();
    if (!inTrayMapping?.mappingReady || inTrayMapping.statusKind !== 'running') throw new Error('mapping/engine stopped while in tray: ' + JSON.stringify(inTrayMapping));
    if (await udpRoundTrip(localPort, 'intray-' + round) !== 'echo:intray-' + round) throw new Error('UDP forwarding failed while in tray round ' + round);
    await sleep(400);

    if (!labeledTrayItems(label).some((x) => x.kind === 'tray')) await ensureLabelTrayVisible(label);
    const invoked = invokeTrayLabel(label);
    if (!invoked.includes('INVOKED')) throw new Error('could not invoke labelled tray icon: ' + invoked);
    await waitFor(() => { const s = windowState(hwnd); return s.visible && !s.iconic && s.width >= 800 && s.height >= 600; }, 10000, 'window really visible after tray restore ' + round);
    await waitFor(async () => { try { const r = await fetch(cdp + '/json/version', { signal: AbortSignal.timeout(1000) }); return r.ok; } catch { return false; } }, 15000, 'CDP after restore ' + round);
    browser = await chromium.connectOverCDP(cdp);
    page = await waitFor(() => { for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) return p; return null; }, 15000, 'restored WebView2 page ' + round);
    await page.waitForSelector('#app-version', { timeout: 15000 });
    await page.waitForFunction(() => (document.querySelector('#app-version')?.textContent ?? '').trim().length > 0, null, { timeout: 15000 });
    await waitFor(() => page.locator('#mapping-rows tr').count().then((n) => n === 1), 5000, 'restored UI shows existing mapping ' + round);
    const ui = await page.evaluate(() => ({ version: document.querySelector('#app-version')?.textContent?.trim(), boot: !document.querySelector('#boot-error')?.hidden, host: document.querySelector('#backend-host')?.value, rowText: document.querySelector('#mapping-rows tr')?.innerText ?? '', pageCount: 1 }));
    if (ui.boot || !ui.version || ui.host !== '127.0.0.1' || !ui.rowText.includes('运行中')) throw new Error('restored UI not healthy: ' + JSON.stringify(ui));
    const freshHwnd = Number(ps('(Get-Process -Id ' + shellPid + ').MainWindowHandle').trim());
    const afterRestore = windowState(hwnd);
    const wv = webviewInfo(debugPort);
    const pages = []; for (const context of browser.contexts()) for (const p of context.pages()) if (p.url().startsWith('http://127.0.0.1:')) pages.push(p.url());
    console.log(JSON.stringify({ round, phase: 'restored', freshHwnd, sameHwnd: freshHwnd === hwnd, win: afterRestore, webview: wv, pageCount: pages.length, nodePid: nodePidOf(shellPid), ui: { version: ui.version, host: ui.host } }));
    if (freshHwnd !== hwnd) throw new Error('HWND unexpectedly recreated');
    if (!afterRestore.visible || afterRestore.iconic || afterRestore.width < 800) throw new Error('window not normally visible after restore');
    if (pages.length !== 1) throw new Error('duplicate WebView pages after restore: ' + pages.length);
    if (wv.browsers !== baselineWebview.browsers || wv.count !== baselineWebview.count) throw new Error('WebView instance count changed after restore (possible duplicate/leak): ' + JSON.stringify({ before: baselineWebview, after: wv }));
    if (nodePidOf(shellPid) !== baselineNode) throw new Error('node backend pid changed on restore');
    if (!trayState().some((x) => x.kind === 'taskbar')) throw new Error('taskbar button not restored');
    if (labeledTrayItems(label).some((x) => x.kind === 'tray')) throw new Error('our tray icon still visible after restore');
    const afterMap = await getMapping();
    if (!afterMap?.mappingReady || afterMap.statusKind !== 'running') throw new Error('mapping not running after restore: ' + JSON.stringify(afterMap));
    if (await udpRoundTrip(localPort, 'restored-' + round) !== 'echo:restored-' + round) throw new Error('UDP forwarding failed after restore round ' + round);
  }

  await page.evaluate(() => window.close()).catch(() => undefined);
  const exited = await Promise.race([new Promise((resolve) => shell.once('exit', () => resolve(true))), sleep(9000).then(() => false)]);
  if (!exited) throw new Error('shell did not exit after window.close');
  await waitFor(() => webviewInfo(debugPort).count === 0, 8000, 'WebView2 processes gone after exit');
  await sleep(250);
  if (nodePidOf(shellPid)) throw new Error('node child still alive after exit');
  const afterExit = trayState();
  const labelledLeft = labeledTrayItems(label);
  console.log(JSON.stringify({ phase: 'exited', exitCode: shell.exitCode, webviewCount: webviewInfo(debugPort).count, trayLeft: afterExit.filter((x) => x.name.includes(label) || x.kind === 'taskbar').map((x) => x.name).concat(labelledLeft.map((x) => x.name)), nodeStillAlive: !!nodePidOf(shellPid) }));
  if (afterExit.some((x) => x.name.includes(label)) || labelledLeft.length > 0) throw new Error('our tray icon still present after exit');
  console.log(JSON.stringify({ phase: 'ALL-PASS', rounds: 3 }));
} catch (error) {
  failed = true; console.error(error);
  try { if (shellPid) execFileSync('taskkill.exe', ['/PID', String(shellPid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  try { if (shell && shell.exitCode === null) shell.kill(); } catch { /* ignore */ }
  try { stun.close(); echo.close(); } catch { /* ignore */ }
  await sleep(350);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
if (failed) process.exit(1);
