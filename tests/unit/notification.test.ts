import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChildProcessNotificationRunner, NotificationQueue, findAutoNotifyScript, resolveNotifyScriptPath, type NotificationRunner, type NotificationRunnerResult } from '../../src/core/notification';
import { makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

class FakeRunner implements NotificationRunner {
  calls: { script: string; port: number; mapName: string; mappingId: number }[] = [];
  attempts = 0; failFirst = 0;
  async run(script: string, port: number, mapName: string, mappingId: number): Promise<NotificationRunnerResult> {
    this.attempts++; this.calls.push({ script, port, mapName, mappingId });
    if (this.attempts <= this.failFirst) return { code: 3, error: '模拟失败' };
    return { code: 0 };
  }
}

const roots: string[] = []; const queues: NotificationQueue[] = [];
afterEach(() => { for (const queue of queues.splice(0)) queue.stop(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function workspace(): string { const ws = makeTempWorkspace('nathelper-notify-'); roots.push(ws.root); return ws.root; }

describe('通知脚本解析', () => {
  it('相对路径按程序目录解析，绝对路径保持', () => {
    const root = workspace(); const abs = path.join(root, 'scripts', 'a.cmd');
    expect(resolveNotifyScriptPath('a.cmd', path.join(root, 'scripts'))).toBe(abs);
    expect(resolveNotifyScriptPath(abs, path.join(root, 'elsewhere'))).toBe(abs);
    expect(resolveNotifyScriptPath('', root)).toBeNull(); expect(resolveNotifyScriptPath('   ', root)).toBeNull();
  });
  it('自动查找先服务端口后本地端口，扩展名顺序 .py/.cmd/.bat/.exe', () => {
    const root = workspace(); const s = path.join(root, 'scripts'); fs.mkdirSync(s, { recursive: true });
    fs.writeFileSync(path.join(s, '60008.cmd'), ''); expect(findAutoNotifyScript(s, 60008, 3)).toBe(path.join(s, '60008.cmd'));
    fs.writeFileSync(path.join(s, '60008.py'), ''); expect(findAutoNotifyScript(s, 60008, 3)).toBe(path.join(s, '60008.py'));
    fs.rmSync(path.join(s, '60008.py')); fs.rmSync(path.join(s, '60008.cmd')); fs.writeFileSync(path.join(s, '3.exe'), '');
    expect(findAutoNotifyScript(s, 60008, 3)).toBe(path.join(s, '3.exe')); expect(findAutoNotifyScript(s, 60008, 60008)).toBeNull();
  });
});

describe('通知队列', () => {
  it('入队后立即执行一次；同脚本换端口只保留最新端口；成功后按 recheck 周期重查', async () => {
    const root = workspace(); const runner = new FakeRunner(); const logs: string[] = [];
    const queue = new NotificationQueue({ baseDir: root, log: (text) => logs.push(text), runner, recheckMs: 60, fileLog: false }); queues.push(queue);
    queue.enqueue('C:\\scripts\\60008.py', 40001, '60008', 1);
    await waitFor(() => runner.calls.length >= 1, 1000, 'first notification'); expect(runner.calls[0]).toMatchObject({ port: 40001, mappingId: 1 });
    queue.enqueue('C:\\scripts\\60008.py', 40002, '60008', 1);
    await waitFor(() => runner.calls.some((c) => c.port === 40002), 1000, 'latest port');
    expect(runner.calls.filter((c) => c.port === 40002).length).toBe(1);
    await waitFor(() => runner.calls.filter((c) => c.port === 40002).length >= 2, 1500, 'periodic recheck');
    queue.stop(); expect(logs.some((line) => line.includes('执行通知脚本'))).toBe(true);
  });
  it('失败后按退避重试，后续成功不再立即重复', async () => {
    const root = workspace(); const runner = new FakeRunner(); runner.failFirst = 1;
    const queue = new NotificationQueue({ baseDir: root, log: () => undefined, runner, recheckMs: 3_600_000, backoffMs: [20, 50], fileLog: false }); queues.push(queue);
    queue.enqueue('C:\\scripts\\x.cmd', 41000, 'map', 7);
    await waitFor(() => runner.calls.length >= 2, 1000, 'retry attempt');
    await sleep(100); expect(runner.calls.length).toBe(2); queue.stop();
  });
  it('端口小于 1024 不通知', async () => {
    const root = workspace(); const runner = new FakeRunner();
    const queue = new NotificationQueue({ baseDir: root, log: () => undefined, runner, fileLog: false }); queues.push(queue);
    queue.enqueue('C:\\scripts\\x.cmd', 3, 'map', 1); await sleep(60); expect(runner.calls.length).toBe(0); queue.stop();
  });
});

describe('真实子进程通知执行', () => {
  it('通过 cmd.exe 运行 .cmd，并把唯一端口参数作为 %1 传入', async () => {
    const root = workspace(); const script = path.join(root, 'notify.cmd');
    fs.writeFileSync(script, '@echo off\r\necho %1>>"%~dp0calls.txt"\r\n', 'ascii');
    const runner = new ChildProcessNotificationRunner({ baseDir: root, execTimeoutMs: 15000 });
    const result = await runner.run(script, 45678, 'test', 1);
    expect(result).toMatchObject({ code: 0 });
    expect(fs.readFileSync(path.join(root, 'calls.txt'), 'utf8').trim()).toBe('45678');
  });
  it('脚本不存在时返回失败而不抛异常', async () => {
    const root = workspace(); const runner = new ChildProcessNotificationRunner({ baseDir: root, execTimeoutMs: 15000 });
    const result = await runner.run(path.join(root, 'missing.cmd'), 45678, 'test', 1); expect(result.code).toBe(-1); expect(result.error).toContain('不存在');
  });
});
