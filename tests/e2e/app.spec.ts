import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { LocalStunServer, getFreeTcpPort, getFreeUdpPort, makeTempWorkspace, sleep } from '../helpers/test-utils';

const projectRoot = path.resolve(__dirname, '..', '..');

interface ServerHandle {
  child: ChildProcessWithoutNullStreams;
  url: string;
  stderr: () => string;
  stop: () => Promise<void>;
}
interface AppSession {
  server: ServerHandle; browser: Browser; context: BrowserContext; page: Page; pageErrors: string[];
}
const cleanups: (() => Promise<void> | void)[] = [];
test.afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) { try { await fn(); } catch { /* best effort */ } } });

function startServer(ws: { userData: string; scripts: string }): Promise<ServerHandle> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  env.NATHELPER_USER_DATA = ws.userData; env.NATHELPER_BASE_DIR = ws.scripts;
  const child = spawn(process.execPath, [path.join(projectRoot, 'dist', 'main', 'main.js'), '--shell'], {
    cwd: projectRoot, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = ''; child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  return new Promise<ServerHandle>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`本地服务启动超时\n${stderr}`)); }, 15000);
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);
        if (!line.startsWith('NAThelper_READY ')) continue;
        try {
          const info = JSON.parse(line.slice('NAThelper_READY '.length)) as { url?: string };
          if (!info.url) throw new Error('缺少 url');
          clearTimeout(timer);
          resolve({ child, url: info.url, stderr: () => stderr, async stop() {
            if (child.exitCode !== null) return;
            await new Promise<void>((done) => {
              const force = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } done(); }, 4000);
              child.once('exit', () => { clearTimeout(force); done(); });
              try { child.stdin.end(); } catch { /* ignore */ }
            });
          } });
        } catch (error) { clearTimeout(timer); child.kill(); reject(error); }
        return;
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`本地服务在就绪前退出（${code}）\n${stderr}`)); });
  });
}

function edgeExecutable(): string | undefined {
  const candidates = [
    process.env.NATHELPER_EDGE_PATH,
    path.join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  return candidates.find((candidate): candidate is string => !!candidate && fs.existsSync(candidate));
}

async function launchBrowser(): Promise<Browser> {
  try { return await chromium.launch({ channel: 'msedge', headless: true }); }
  catch (channelError) {
    const executablePath = edgeExecutable();
    if (!executablePath) throw channelError;
    return chromium.launch({ executablePath, headless: true });
  }
}

async function openApp(ws: { userData: string; scripts: string }): Promise<AppSession> {
  const server = await startServer(ws); cleanups.push(() => server.stop());
  const browser = await launchBrowser(); cleanups.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1264, height: 815 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(server.url).origin });
  const page = await context.newPage();
  const pageErrors: string[] = []; page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#boot-error')).toBeHidden();
  await expect(page.locator('#app-version')).toHaveText(/^\d+\.\d+\.\d+$/);
  await expect(page.locator('#backend-host')).not.toHaveValue('');
  // 每次启动都会显示内置教程；关闭只影响本次会话，无「不再显示」持久化开关。
  await expect(page.locator('#startup-tutorial')).toBeVisible();
  const lang = await page.evaluate(() => document.documentElement.lang);
  if (lang === 'en') {
    await expect(page.locator('#tutorial-title')).toHaveText('Configuration Guide for eMule / BT Applications');
    await expect(page.locator('#startup-tutorial .tutorial-body')).toContainText('UDP mapping timeout on carrier NAT devices');
  } else {
    await expect(page.locator('#tutorial-title')).toHaveText('eMule / BT 类软件配置说明');
    await expect(page.locator('#startup-tutorial .tutorial-body')).toContainText('运营商 NAT 设备的 UDP 映射超时通常较短');
  }
  await expect(page.locator('#startup-tutorial input[type="checkbox"]')).toHaveCount(0);
  await page.locator('#tutorial-close').click();
  await expect(page.locator('#startup-tutorial')).toBeHidden();
  return { server, browser, context, page, pageErrors };
}

function readText(file: string): string { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function settingsFromDisk(file: string): Record<string, unknown> { try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { return {}; } }
async function setInputReplacing(page: Page, selector: string, value: string): Promise<void> {
  const input = page.locator(selector); await input.click(); await page.keyboard.press('Control+A'); await page.keyboard.type(value);
}


async function invokeFromPage<T = unknown>(page: Page, method: string, args: unknown[]): Promise<{ ok: boolean; result?: T; error?: string }> {
  return await page.evaluate(async ({ method, args }) => {
    const token = new URLSearchParams(location.search).get('token') ?? '';
    const response = await fetch('/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-NAThelper-Token': token }, body: JSON.stringify({ method, args }) });
    return await response.json();
  }, { method, args });
}

test('服务地址可全选替换并持久化；名称历史、通知脚本选择立即生效且跨重启保持', async () => {
  const ws = makeTempWorkspace('nathelper-ui-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
  const settingsFile = path.join(ws.userData, 'settings.json');
  const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
  const callsFile = path.join(ws.scripts, 'calls.txt');
  const scriptOne = path.join(ws.scripts, 'notify-one.cmd');
  const scriptTwo = path.join(ws.scripts, 'notify-two.cmd');
  fs.writeFileSync(scriptOne, '@echo off\r\nrem One 通知脚本\r\necho one:%1>>"%~dp0calls.txt"\r\n', 'utf8');
  fs.writeFileSync(scriptTwo, '@echo off\r\nrem Two 通知脚本\r\necho two:%1>>"%~dp0calls.txt"\r\n', 'utf8');

  const first = await openApp(ws); const page = first.page;
  const host = page.locator('#backend-host');
  await expect(host).toHaveValue('127.0.0.1');
  // 1) 全选替换：Control+A 后键入，旧内容必须整体被替换（不是逐字退格）。
  await setInputReplacing(page, '#backend-host', '10.20.30.40');
  await expect(host).toHaveValue('10.20.30.40');
  // 2) 全选后用系统剪贴板粘贴。
  await page.evaluate(() => navigator.clipboard.writeText('192.168.50.9'));
  await host.click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Control+V');
  await expect(host).toHaveValue('192.168.50.9');
  await expect.poll(() => settingsFromDisk(settingsFile).lastBackendHost, { timeout: 5000 }).toBe('192.168.50.9');

  await page.locator('#upnp-toggle').uncheck();
  await setInputReplacing(page, '#stun-input', stun.endpoint);
  await setInputReplacing(page, '#backend-host', '127.0.0.1');

  // 新映射默认通知脚本：通过“选择通知脚本”列表选择 A（UI 不提供源码编辑框）。
  await expect(page.locator('#notify-script')).toHaveCount(0);
  await expect(page.locator('#notify-editor-btn')).toHaveCount(0);
  await page.locator('#notify-choose-btn').click();
  await expect(page.locator('#notify-dialog')).toBeVisible();
  await expect(page.locator('#notify-dialog textarea')).toHaveCount(0);
  const optionOne = page.locator('#notify-option-list .notify-option').filter({ hasText: 'notify-one.cmd' });
  await expect(optionOne).toContainText('One 通知脚本');
  await expect(optionOne).toContainText(scriptOne);
  await optionOne.locator('input[type=radio]').check();
  await page.locator('#notify-dialog-apply').click();
  await expect(page.locator('#notify-dialog-feedback')).toContainText('已保存', { timeout: 8000 });
  await page.locator('#notify-dialog [data-close="notify-dialog"]').first().click();
  await expect(page.locator('#notify-dialog')).toBeHidden();
  await expect(page.locator('#notify-pick-name')).toHaveText('notify-one.cmd');
  await expect(page.locator('#notify-pick-path')).toHaveText(scriptOne);

  await page.locator('#local-port').fill(String(localPort));
  await page.locator('#backend-port').fill(String(backendPort));
  await page.locator('#mapping-name').fill('持久化名称');
  await page.locator('#add-mapping').click();
  await expect(page.locator('#form-feedback')).toContainText('已添加并启动');

  const row = page.locator('#mapping-rows tr').filter({ hasText: '持久化名称' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.status-pill')).toHaveText('运行中', { timeout: 8000 });
  await expect(row.locator('.public-addr')).toHaveText(`127.0.0.1:${localPort}`);
  await expect.poll(() => readText(callsFile).includes(`one:${localPort}`), { timeout: 8000 }).toBe(true);
  expect(readText(callsFile).split(/\r?\n/).filter(Boolean).filter((line) => line === `one:${localPort}`).length).toBe(1);
  await expect(page.locator('#mapping-name')).toHaveValue(''); await expect(page.locator('#local-port')).toHaveValue(''); await expect(page.locator('#backend-port')).toHaveValue('');
  await expect(host).toHaveValue('127.0.0.1'); await expect(page.locator('#notify-pick-path')).toHaveText(scriptOne);

  // 3) 映射已建立后，从脚本列表切换为 B：立即用当前公网端口重跑一次，不重启映射。
  await page.locator('#mapping-notify-btn').click();
  await expect(page.locator('#notify-dialog')).toBeVisible();
  await expect(page.locator('#notify-dialog-current')).toContainText('notify-one.cmd');
  await expect(page.locator('#notify-option-list .notify-option').filter({ hasText: 'notify-one.cmd' }).locator('.notify-badge.current')).toBeVisible();
  await page.locator('#notify-option-list .notify-option').filter({ hasText: 'notify-two.cmd' }).locator('input[type=radio]').check();
  await page.locator('#notify-dialog-apply').click();
  await expect.poll(() => readText(callsFile).includes(`two:${localPort}`), { timeout: 8000 }).toBe(true);
  await expect(page.locator('#notify-dialog-feedback')).toContainText('已切换', { timeout: 8000 });
  await expect(page.locator('#notify-dialog-current')).toContainText('notify-two.cmd');
  await expect(page.locator('#notify-dialog-current')).toContainText(scriptTwo);
  await page.locator('#notify-dialog [data-close="notify-dialog"]').first().click();
  await expect(page.locator('#notify-dialog')).toBeHidden();
  await expect(page.locator('#notify-pick-name')).toHaveText('notify-two.cmd');
  await sleep(200); let lines = readText(callsFile).split(/\r?\n/).filter(Boolean);
  expect(lines.filter((line) => line === `two:${localPort}`).length).toBe(1);
  expect(lines.filter((line) => line === `one:${localPort}`).length).toBe(1);

  // 重复提交同一个生效脚本不应重复触发。
  await page.locator('#mapping-notify-btn').click();
  await expect(page.locator('#notify-dialog-current')).toContainText('notify-two.cmd');
  await page.locator('#notify-dialog-apply').click();
  await expect(page.locator('#notify-dialog-feedback')).toContainText('已切换', { timeout: 8000 });
  await sleep(600); lines = readText(callsFile).split(/\r?\n/).filter(Boolean);
  expect(lines.filter((line) => line === `two:${localPort}`).length).toBe(1);
  await page.locator('#notify-dialog [data-close="notify-dialog"]').first().click();
  await expect(page.locator('#name-chips .history-chip').filter({ hasText: '持久化名称' })).toHaveCount(1);

  await expect(page.locator('.toast')).toHaveCount(0, { timeout: 6000 });
  await page.locator('.scroll-area').evaluate((el) => { el.scrollTop = 0; });
  fs.mkdirSync(path.join(projectRoot, 'docs', 'screenshots'), { recursive: true });
  await page.screenshot({ path: path.join(projectRoot, 'docs', 'screenshots', 'ui-dashboard.png') });

  // 重启前把服务地址改成一个尚未提交的新值，验证“上次输入”本身也被保存。
  await setInputReplacing(page, '#backend-host', '192.168.50.7');
  await expect.poll(() => settingsFromDisk(settingsFile).lastBackendHost, { timeout: 5000 }).toBe('192.168.50.7');
  expect(first.pageErrors).toEqual([]);
  await first.context.close(); await first.browser.close(); await first.server.stop();
  await stun.close(); cleanups.pop();

  const second = await openApp(ws);
  await expect(second.page.locator('#backend-host')).toHaveValue('192.168.50.7');
  await expect(second.page.locator('#notify-pick-path')).toHaveText(scriptTwo);
  await expect(second.page.locator('#notify-pick-name')).toHaveText('notify-two.cmd');
  await expect(second.page.locator('#stun-input')).toHaveValue(stun.endpoint);
  await expect(second.page.locator('#name-chips .history-chip').filter({ hasText: '持久化名称' })).toHaveCount(1);
  const historyOptions = await second.page.locator('#name-history option').evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
  expect(historyOptions).toContain('持久化名称');
  await expect(second.page.locator('#mapping-rows tr')).toHaveCount(0); // 映射本身不跨重启恢复
  expect(second.pageErrors).toEqual([]);
});


test('黑名单对话框校验/添加/删除，端口检查失败不会卡住界面，无效表单不创建映射', async () => {
  const ws = makeTempWorkspace('nathelper-ui-validation-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const app = await openApp(ws); const page = app.page;

  await page.locator('#blacklist-btn').click();
  await expect(page.locator('#blacklist-dialog')).toBeVisible();
  await page.locator('#blacklist-input').fill('abc'); await page.locator('#blacklist-form').press('Enter');
  await expect(page.locator('#blacklist-feedback')).toContainText('添加失败');
  await page.locator('#blacklist-input').fill('113.75.*.*'); await page.locator('#blacklist-form').press('Enter');
  await expect(page.locator('#blacklist-rows tr')).toHaveCount(1);
  await expect(page.locator('#blacklist-rows tr')).toContainText('113.75.0.0/16'); await expect(page.locator('#blacklist-count')).toHaveText('1');
  await page.locator('#blacklist-rows [data-delete-rule]').click(); await expect(page.locator('#blacklist-rows tr')).toHaveCount(0);
  await expect(page.locator('#blacklist-empty')).toBeVisible();
  await page.locator('#blacklist-input').fill('10.0.0.1'); await page.locator('#blacklist-form').press('Enter'); await expect(page.locator('#blacklist-rows tr')).toHaveCount(1);
  await page.locator('#blacklist-clear-btn').click(); await expect(page.locator('#blacklist-rows tr')).toHaveCount(0);
  await page.locator('[data-close="blacklist-dialog"]').first().click(); await expect(page.locator('#blacklist-dialog')).toBeHidden();

  await page.locator('#portcheck-port').fill('0'); await page.locator('#portcheck-btn').click();
  await expect(page.locator('#portcheck-result')).toHaveText('失败（见日志）'); await expect(page.locator('#portcheck-btn')).toBeEnabled();
  await expect(page.locator('#logs')).toContainText('本地端口无效');

  await page.locator('#backend-port').fill('0'); await page.locator('#add-mapping').click();
  await expect(page.locator('#form-feedback')).toContainText('服务端口无效'); await expect(page.locator('#mapping-rows tr')).toHaveCount(0);
  await page.locator('.proto-btn[data-proto="tcp"]').click();
  await expect(page.locator('#bt-guard')).toBeEnabled(); await expect(page.locator('#proxy-protocol')).toBeEnabled();
  await expect(page.locator('#proxy-v1')).toBeDisabled();
  await page.locator('#proxy-option').click(); await expect(page.locator('#proxy-protocol')).toBeChecked(); await expect(page.locator('#proxy-v1')).toBeEnabled();
  await page.locator('.proto-btn[data-proto="udp"]').click(); await expect(page.locator('#bt-guard')).toBeDisabled(); await expect(page.locator('#proxy-protocol')).toBeDisabled();
  expect(app.pageErrors).toEqual([]);
});

test('BT 反吸血复选框连续切换不会导致整页滚动或底部空白，界面保持可用', async () => {
  const ws = makeTempWorkspace('nathelper-ui-bt-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const app = await openApp(ws); const page = app.page;
  await page.locator('.proto-btn[data-proto="tcp"]').click();
  await expect(page.locator('#bt-guard')).toBeEnabled();
  const snapshot = () => page.evaluate(() => {
    const scrollArea = document.querySelector('.scroll-area') as HTMLElement;
    return { windowScrollY: window.scrollY, docHeight: document.documentElement.scrollHeight, viewportHeight: window.innerHeight, scrollTop: scrollArea.scrollTop };
  });
  await page.locator('#bt-option').scrollIntoViewIfNeeded();
  await expect(page.locator('#bt-option')).toBeInViewport();
  const before = await snapshot();
  expect(before.windowScrollY).toBe(0); expect(before.docHeight).toBe(before.viewportHeight);
  for (let i = 1; i <= 8; i++) {
    await page.locator('#bt-option').click();
    if (i % 2 === 1) await expect(page.locator('#bt-guard')).toBeChecked(); else await expect(page.locator('#bt-guard')).not.toBeChecked();
    await page.waitForTimeout(80);
    const after = await snapshot();
    expect(after.windowScrollY).toBe(0);
    expect(after.docHeight).toBe(after.viewportHeight);
    expect(after.scrollTop).toBe(before.scrollTop);
  }
  await page.locator('#add-mapping').click();
  await expect(page.locator('#form-feedback')).toContainText('服务端口无效');
  expect(app.pageErrors).toEqual([]);
});

test('通知脚本选择器显示名称/说明/路径与当前选择；无源码编辑框；非法脚本不可选；切换后立即重跑；重启保持', async () => {
  const ws = makeTempWorkspace('nathelper-ui-script-choice-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
  const callsFile = path.join(ws.scripts, 'calls.txt');
  const scriptA = path.join(ws.scripts, 'edit-me.cmd');
  const scriptB = path.join(ws.scripts, 'notify-b.cmd');
  fs.writeFileSync(scriptA, '@echo off\r\nrem 门户 A 通知脚本\r\necho v1:%1>>"%~dp0calls.txt"\r\n', 'utf8');
  fs.writeFileSync(scriptB, '@echo off\r\nrem 门户 B 通知脚本\r\necho v2:%1>>"%~dp0calls.txt"\r\n', 'utf8');
  fs.writeFileSync(path.join(ws.scripts, 'empty.cmd'), '', 'utf8');
  const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();

  const first = await openApp(ws); const page = first.page;
  await page.locator('#upnp-toggle').uncheck();
  await setInputReplacing(page, '#stun-input', stun.endpoint);
  await page.locator('#local-port').fill(String(localPort));
  await page.locator('#backend-port').fill(String(backendPort));
  await page.locator('#mapping-name').fill('脚本选择映射');
  await page.locator('#notify-choose-btn').click();
  await expect(page.locator('#notify-dialog')).toBeVisible();
  await expect(page.locator('#notify-dialog textarea')).toHaveCount(0);
  const list = page.locator('#notify-option-list');
  const optionA = list.locator('.notify-option').filter({ hasText: 'edit-me.cmd' });
  const optionB = list.locator('.notify-option').filter({ hasText: 'notify-b.cmd' });
  const optionEmpty = list.locator('.notify-option').filter({ hasText: 'empty.cmd' });
  await expect(optionA).toContainText('门户 A 通知脚本');
  await expect(optionA).toContainText(scriptA);
  await expect(optionB).toContainText('门户 B 通知脚本');
  await expect(optionB).toContainText(scriptB);
  await expect(optionEmpty).toContainText('无效');
  await expect(optionEmpty.locator('input[type=radio]')).toBeDisabled();
  await optionA.locator('input[type=radio]').check();
  await page.locator('#notify-dialog-apply').click();
  await expect(page.locator('#notify-dialog-feedback')).toContainText('已保存', { timeout: 8000 });
  await page.locator('#notify-dialog [data-close="notify-dialog"]').first().click();
  await expect(page.locator('#notify-pick-name')).toHaveText('edit-me.cmd');
  await page.locator('#add-mapping').click();
  const row = page.locator('#mapping-rows tr').filter({ hasText: '脚本选择映射' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.status-pill')).toHaveText('运行中', { timeout: 8000 });
  await expect.poll(() => readText(callsFile).includes(`v1:${localPort}`), { timeout: 8000 }).toBe(true);

  await row.click();
  await page.locator('#mapping-notify-btn').click();
  await expect(page.locator('#notify-dialog')).toBeVisible();
  await expect(page.locator('#notify-dialog-current')).toContainText('当前选中：edit-me.cmd');
  await expect(page.locator('#notify-dialog-current')).toContainText(scriptA);
  await expect(optionA.locator('.notify-badge.current')).toBeVisible();
  await expect(list.locator('.notify-option').filter({ hasText: 'notify-b.cmd' }).locator('.notify-badge.current')).toHaveCount(0);
  await expect(page.locator('#notify-dialog textarea')).toHaveCount(0);

  // 从列表切换到 B：当前映射不重启，立即按 B 重跑一次。
  await optionB.locator('input[type=radio]').check();
  await page.locator('#notify-dialog-apply').click();
  await expect(page.locator('#notify-dialog-feedback')).toContainText('已切换', { timeout: 8000 });
  await expect.poll(() => readText(callsFile).includes(`v2:${localPort}`), { timeout: 8000 }).toBe(true);
  await expect(page.locator('#notify-dialog-current')).toContainText('当前选中：notify-b.cmd');
  await expect(row.locator('.status-pill')).toHaveText('运行中');
  await page.locator('#notify-dialog [data-close="notify-dialog"]').first().click();
  await sleep(200);
  const counts = () => readText(callsFile).split(/\r?\n/).filter(Boolean);
  expect(counts().filter((line) => line === `v1:${localPort}`).length).toBe(1);
  expect(counts().filter((line) => line === `v2:${localPort}`).length).toBe(1);
  await expect(page.locator('#notify-pick-path')).toHaveText(scriptB);
  expect(first.pageErrors).toEqual([]);

  // 重启应用（新 server 进程 + 新页面）：选中的 B 仍保持，新建映射会实际执行 B。
  await first.context.close(); await first.browser.close(); await first.server.stop();
  expect(settingsFromDisk(path.join(ws.userData, 'settings.json')).lastNotifyScript).toBe(scriptB);
  const second = await openApp(ws); const page2 = second.page;
  await expect(page2.locator('#notify-pick-name')).toHaveText('notify-b.cmd');
  await expect(page2.locator('#notify-pick-path')).toHaveText(scriptB);
  await page2.locator('#upnp-toggle').uncheck();
  await setInputReplacing(page2, '#stun-input', stun.endpoint);
  const localPort2 = await getFreeUdpPort();
  await page2.locator('#local-port').fill(String(localPort2));
  await page2.locator('#backend-port').fill(String(await getFreeUdpPort()));
  await page2.locator('#mapping-name').fill('脚本选择映射2');
  await page2.locator('#add-mapping').click();
  const row2 = page2.locator('#mapping-rows tr').filter({ hasText: '脚本选择映射2' });
  await expect(row2).toHaveCount(1);
  await expect(row2.locator('.status-pill')).toHaveText('运行中', { timeout: 8000 });
  await expect.poll(() => readText(callsFile).includes(`v2:${localPort2}`), { timeout: 8000 }).toBe(true);
  // 默认脚本（新建映射的草稿）也能在重启后通过列表看到当前选中与路径。
  await page2.locator('#notify-choose-btn').click();
  await expect(page2.locator('#notify-dialog-current')).toContainText('当前选中：notify-b.cmd');
  await expect(page2.locator('#notify-dialog-current')).toContainText(scriptB);
  await page2.locator('#notify-dialog [data-close="notify-dialog"]').first().click();
  expect(second.pageErrors).toEqual([]);
});


test('日志 DOM 与内存数组/计数一致：2500 上限、重新 bootstrap、服务端自动清空、手动清空', async () => {
  test.setTimeout(180000);
  const ws = makeTempWorkspace('nathelper-ui-logs-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
  const app = await openApp(ws); const page = app.page;
  await page.locator('#upnp-toggle').uncheck();
  await setInputReplacing(page, '#stun-input', stun.endpoint);
  await page.locator('.proto-btn[data-proto="tcp"]').click();
  await page.locator('#local-port').fill(String(await getFreeTcpPort()));
  await page.locator('#backend-port').fill(String(await getFreeTcpPort()));
  await page.locator('#mapping-name').fill('日志压测');
  await page.locator('#add-mapping').click();
  await expect(page.locator('#mapping-rows tr')).toHaveCount(1);
  const id = Number(await page.locator('#mapping-rows tr').first().getAttribute('data-id'));

  // 逐次切换 BT 反吸血开关产生约 2600 条短日志（<100k 字符，不触发服务端自动清空）。
  await page.evaluate(async ({ id }) => {
    const token = new URLSearchParams(location.search).get('token') ?? '';
    const call = (enabled: boolean) => fetch('/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-NAThelper-Token': token }, body: JSON.stringify({ method: 'setBtGuard', args: [id, enabled] }) }).then((r) => r.json());
    for (let i = 0; i < 2600; i++) await call(i % 2 === 0);
  }, { id });
  const domCount = () => page.evaluate(() => document.querySelectorAll('#logs .log-line').length);
  await expect.poll(domCount, { timeout: 60000 }).toBe(2500);
  await expect(page.locator('#log-count')).toHaveText('2500 条');
  expect(await domCount()).toBe(2500); // 数组截断后 DOM 也同步删掉了超出的旧节点

  // 重新 bootstrap（刷新页面）：仍只渲染最后 2500 条，计数一致。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-version')).toHaveText(/^\d+\.\d+\.\d+$/);
  // 刷新页面（重新启动前端）仍会显示教程；关闭后继续测试。
  await expect(page.locator('#startup-tutorial')).toBeVisible();
  await page.locator('#tutorial-close').click();
  await expect(page.locator('#startup-tutorial')).toBeHidden();
  await expect.poll(domCount, { timeout: 30000 }).toBe(2500);
  await expect(page.locator('#log-count')).toHaveText('2500 条');

  // 用长日志让服务端触发“日志已达上限，已自动清空”；DOM 必须同步清零后继续追加。
  await page.evaluate(async () => {
    const token = new URLSearchParams(location.search).get('token') ?? '';
    const invalid = { protocol: 'udp', localPort: 'x', backendHost: '127.0.0.1', backendPort: '1234', name: '', stun: '127.0.0.1:1', useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false };
    const call = () => fetch('/api/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-NAThelper-Token': token }, body: JSON.stringify({ method: 'addMapping', args: [invalid] }) }).then((r) => r.json());
    for (let i = 0; i < 2000; i += 100) await Promise.all(Array.from({ length: 100 }, () => call()));
  });
  await expect(page.locator('#logs')).toContainText('日志已达上限，已自动清空', { timeout: 60000 });
  const snapshot = await page.evaluate(() => ({ dom: document.querySelectorAll('#logs .log-line').length, label: (document.querySelector('#log-count')?.textContent ?? '').trim() }));
  expect(snapshot.dom).toBeLessThan(2500);
  expect(snapshot.label).toBe(`${snapshot.dom} 条`); // DOM 数 === logCount === logs 数组长度

  // 手动清空：旧 DOM 全部移除；清空操作自身追加的“日志已清空”是新的 1 条（DOM/计数一致）。
  await page.locator('#clear-log-btn').click();
  await expect(page.locator('#logs .log-line')).toHaveCount(1);
  await expect(page.locator('#logs')).toContainText('日志已清空');
  await expect(page.locator('#log-count')).toHaveText('1 条');
  expect(await domCount()).toBe(1);
  expect(app.pageErrors).toEqual([]);
});

test('PortSniper：未勾选隐藏设置；主 UI 探测窗口；勾选后填外部/服务端口自动打洞并创建运行中映射；重启保留设置', async () => {
  const ws = makeTempWorkspace('nathelper-ui-sniper-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const stun = await LocalStunServer.start(() => 45059); cleanups.push(() => stun.close()); // 所有探针都落在窗口 45056–49151 的目标端口
  const echo = dgram.createSocket('udp4');
  await new Promise<void>((resolve, reject) => { echo.once('error', reject); echo.bind(0, '127.0.0.1', () => resolve()); });
  echo.on('message', (msg, rinfo) => echo.send(Buffer.concat([Buffer.from('echo:'), msg]), rinfo.port, rinfo.address));
  cleanups.push(() => new Promise<void>((resolve) => { try { echo.close(() => resolve()); } catch { resolve(); } }));
  const backendPort = echo.address().port;
  const app = await openApp(ws); const page = app.page;
  await page.locator('#upnp-toggle').uncheck();
  await setInputReplacing(page, '#stun-input', stun.endpoint);
  await expect(page.locator('#use-portsniper')).not.toBeChecked();
  await expect(page.locator('#sniper-fields')).toBeHidden();

  // 主 UI 的“探测窗口”入口：UDP 与 TCP 都使用 PortSniper 的探测逻辑。
  await page.locator('#sniper-probe-proto').selectOption('udp');
  await page.locator('#sniper-probe-btn').click();
  await expect(page.locator('#sniper-probe-result')).toContainText('UDP 窗口 45056–49151', { timeout: 10000 });
  await expect(page.locator('#sniper-probe-result')).toContainText('45059');
  await expect(page.locator('#sniper-probe-result')).toContainText('127.0.0.1:45059');
  await page.locator('#sniper-probe-proto').selectOption('tcp');
  await page.locator('#sniper-probe-btn').click();
  await expect(page.locator('#sniper-probe-result')).toContainText('TCP 窗口 45056–49151', { timeout: 10000 });

  await page.locator('#sniper-option').click();
  await expect(page.locator('#use-portsniper')).toBeChecked();
  await expect(page.locator('#sniper-fields')).toBeVisible();
  await expect(page.locator('#local-port')).toBeDisabled();
  await expect(page.locator('#sniper-service-note')).toContainText('服务端口 = 本机服务实际监听的端口');
  await page.locator('#sniper-external-port').fill('45059');
  await page.locator('#backend-port').fill(String(backendPort));
  await page.locator('#mapping-name').fill('PortSniper UI');
  await page.locator('#add-mapping').click();
  await expect(page.locator('#form-feedback')).toContainText('已添加并启动');
  const row = page.locator('#mapping-rows tr').filter({ hasText: 'PortSniper UI' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('PortSniper');
  await expect(row.locator('.status-pill')).toHaveText('运行中 · PortSniper', { timeout: 10000 });
  await expect(row.locator('.public-addr')).toHaveText('127.0.0.1:45059', { timeout: 10000 });
  const localPort = Number((await row.locator('td').nth(2).locator('.cell-strong').textContent())?.trim() ?? '');
  expect(localPort).toBeGreaterThanOrEqual(10000);
  expect(localPort).toBeLessThanOrEqual(60000);

  // 狙击得到的本地端口已自动建立到服务端口的真实 UDP 转发。
  const reply = await new Promise<string>((resolve, reject) => {
    const client = dgram.createSocket('udp4'); const timer = setTimeout(() => { client.close(); reject(new Error('UDP echo timeout')); }, 3000);
    client.once('error', (error) => { clearTimeout(timer); try { client.close(); } catch { /* ignore */ } reject(error); });
    client.on('message', (msg) => { clearTimeout(timer); client.close(); resolve(msg.toString('utf8')); });
    client.send('ui-test', localPort, '127.0.0.1');
  });
  expect(reply).toBe('echo:ui-test');
  await expect.poll(() => settingsFromDisk(path.join(ws.userData, 'settings.json')).lastUsePortSniper, { timeout: 5000 }).toBe(true);
  expect(settingsFromDisk(path.join(ws.userData, 'settings.json')).lastSniperExternalPort).toBe('45059');
  expect(app.pageErrors).toEqual([]);

  // 重启应用（新 server 进程 + 新页面）：PortSniper 勾选与外部端口配置恢复；映射仍按既有约定不跨重启自动恢复。
  await app.context.close(); await app.browser.close(); await app.server.stop();
  const second = await openApp(ws); const page2 = second.page;
  await expect(page2.locator('#use-portsniper')).toBeChecked();
  await expect(page2.locator('#sniper-external-port')).toHaveValue('45059');
  await expect(page2.locator('#sniper-fields')).toBeVisible();
  await expect(page2.locator('#mapping-rows tr')).toHaveCount(0);
  expect(second.pageErrors).toEqual([]);
});

test('简中 / 英语切换立即生效并持久化到用户设置', async () => {
  const ws = makeTempWorkspace();
  const previousLang = process.env.NATHELPER_LANG;
  process.env.NATHELPER_LANG = 'zh-CN';
  cleanups.push(() => { if (previousLang === undefined) delete process.env.NATHELPER_LANG; else process.env.NATHELPER_LANG = previousLang; });
  const app = await openApp(ws);
  const page = app.page;
  await expect(page.locator('#form-title')).toHaveText('新建映射');
  await expect(page.locator('#add-mapping')).toContainText('添加并启动');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');

  await page.locator('#lang-en').click();
  await expect(page.locator('#form-title')).toHaveText('New Mapping');
  await expect(page.locator('#add-mapping')).toContainText('Add & Start');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
  await expect.poll(() => settingsFromDisk(path.join(ws.userData, 'settings.json')).uiLang, { timeout: 5000 }).toBe('en');
  await expect(page.locator('#logs')).toContainText('started');

  await app.context.close(); await app.browser.close(); await app.server.stop();
  delete process.env.NATHELPER_LANG; // 重启不靠环境变量，验证持久化
  const second = await openApp(ws);
  await expect(second.page.locator('#form-title')).toHaveText('New Mapping');
  expect(await second.page.evaluate(() => document.documentElement.lang)).toBe('en');
  await second.page.locator('#lang-zh').click();
  await expect(second.page.locator('#form-title')).toHaveText('新建映射');
  expect(await second.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');
  await expect.poll(() => settingsFromDisk(path.join(ws.userData, 'settings.json')).uiLang, { timeout: 5000 }).toBe('zh-CN');
  expect(second.pageErrors).toEqual([]);
});
