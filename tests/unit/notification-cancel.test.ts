import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChildProcessNotificationRunner, NotificationQueue, findPython, type NotificationRunner, type NotificationRunnerResult } from '../../src/core/notification';
import { makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

class AbortAwareRunner implements NotificationRunner {
  calls: { script: string; port: number; mappingId: number }[] = [];
  aborted = 0;
  async run(script: string, port: number, _mapName: string, mappingId: number, signal?: AbortSignal): Promise<NotificationRunnerResult> {
    this.calls.push({ script, port, mappingId });
    return await new Promise<NotificationRunnerResult>((resolve) => {
      if (signal?.aborted) { this.aborted++; resolve({ code: -1, aborted: true, error: '取消' }); return; }
      signal?.addEventListener('abort', () => { this.aborted++; resolve({ code: -1, aborted: true, error: '取消' }); }, { once: true });
    });
  }
}

class InstantRunner implements NotificationRunner {
  calls: { script: string; port: number; mappingId: number }[] = [];
  async run(script: string, port: number, _mapName: string, mappingId: number): Promise<NotificationRunnerResult> {
    this.calls.push({ script, port, mappingId }); return { code: 0 };
  }
}

class NeverRunner implements NotificationRunner {
  calls = 0;
  run(): Promise<NotificationRunnerResult> { this.calls++; return new Promise<NotificationRunnerResult>(() => { /* never settles, ignores abort */ }); }
}

const roots: string[] = []; const queues: NotificationQueue[] = [];
afterEach(async () => { for (const queue of queues.splice(0)) await queue.stop(200); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function workspace(): string { const ws = makeTempWorkspace('nathelper-notify-cancel-'); roots.push(ws.root); return ws.root; }
function queueWith(root: string, runner: NotificationRunner, extra: Record<string, unknown> = {}): NotificationQueue {
  const queue = new NotificationQueue({ baseDir: root, log: () => undefined, runner, fileLog: false, recheckMs: 3_600_000, ...extra });
  queues.push(queue); return queue;
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } }
function readPids(file: string): number[] { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => n > 0); } catch { return []; } }

describe('NotificationQueue 按 mappingId 取消', () => {
  it('enqueue 新端口会 abort 旧在途任务并立即用最新端口重跑；cancelMapping 后不再有任何重跑', async () => {
    const root = workspace(); const runner = new AbortAwareRunner();
    const queue = queueWith(root, runner, { recheckMs: 20, cancelDrainMs: 1000 });
    queue.enqueue('C:\\scripts\\x.py', 40001, 'm1', 1);
    await waitFor(() => runner.calls.length === 1, 1000, 'first call');
    queue.enqueue('C:\\scripts\\x.py', 40002, 'm1', 1);
    await waitFor(() => runner.calls.some((c) => c.port === 40002), 1000, 'latest port');
    expect(runner.aborted).toBeGreaterThanOrEqual(1);
    await queue.cancelMapping(1);
    expect(queue.snapshot()).toEqual([]);
    const callsAtCancel = runner.calls.length;
    await sleep(120);
    expect(runner.calls.length).toBe(callsAtCancel); // 成功后也没有周期 recheck 重跑
  });

  it('同一脚本用于两个映射时各自独立；cancelMapping(1) 不影响映射 2', async () => {
    const root = workspace(); const runner = new InstantRunner();
    const queue = queueWith(root, runner);
    queue.enqueue('C:\\scripts\\same.py', 40011, 'm1', 1);
    queue.enqueue('C:\\scripts\\same.py', 40012, 'm2', 2);
    await waitFor(() => runner.calls.length === 2, 1500, 'both mappings called');
    expect(runner.calls.map((c) => c.mappingId).sort()).toEqual([1, 2]);
    await queue.cancelMapping(1);
    const remaining = queue.snapshot();
    expect(remaining.map((j) => j.mappingId)).toEqual([2]);
    await sleep(60); expect(runner.calls.length).toBe(2);
  });

  it('stop() abort 正在执行的任务并等待落地；对不响应取消的 runner 也有有限 drain 超时', async () => {
    const root = workspace(); const runner = new AbortAwareRunner();
    const queue = queueWith(root, runner, { cancelDrainMs: 1000 });
    queue.enqueue('C:\\scripts\\x.py', 40021, 'm', 1);
    await waitFor(() => runner.calls.length === 1, 1000, 'started');
    const startedAt = Date.now(); await queue.stop(1000);
    expect(runner.aborted).toBeGreaterThanOrEqual(1);
    expect(Date.now() - startedAt).toBeLessThan(1500);
    await sleep(60); expect(runner.calls.length).toBe(1);

    const never = new NeverRunner(); const stuck = queueWith(root, never);
    stuck.enqueue('C:\\scripts\\stuck.py', 40022, 'm', 2);
    await waitFor(() => never.calls === 1, 1000, 'stuck started');
    const t = Date.now(); await stuck.stop(80);
    expect(Date.now() - t).toBeLessThan(800); // 有限 drain，不永久卡住 shutdown
  });
});

describe('通知子进程树取消 / 超时', () => {
  function scriptPair(root: string, tag: string): { cmd: string; pids: string } {
    const python = findPython(root);
    if (!python) throw new Error('测试环境没有 Python，无法验证孙进程清理');
    const py = path.join(root, `sleeper-${tag}.py`);
    const pids = path.join(root, `pids-${tag}.txt`);
    fs.writeFileSync(py, 'import os, sys, time\n' +
      'open(os.path.join(os.path.dirname(os.path.abspath(__file__)), ' + JSON.stringify(`pids-${tag}.txt`) + '), "a").write(str(os.getpid()) + "\\n")\n' +
      'time.sleep(120)\n', 'utf8');
    const cmd = path.join(root, `run-${tag}.cmd`);
    fs.writeFileSync(cmd, `@echo off\r\n"${python.command}" "${py}" %1\r\n`, 'ascii');
    return { cmd, pids };
  }

  it('AbortSignal 取消会 taskkill 整棵进程树（cmd → python）并等到 close；返回后孙进程已退出', async () => {
    const root = workspace(); const { cmd, pids } = scriptPair(root, 'abort-t');
    const runner = new ChildProcessNotificationRunner({ baseDir: root, execTimeoutMs: 60000 });
    const controller = new AbortController();
    const pending = runner.run(cmd, 45678, 'map', 1, controller.signal);
    await waitFor(() => readPids(pids).length > 0, 8000, 'python grandchild started');
    const ids = readPids(pids);
    expect(ids.every((id) => alive(id))).toBe(true);
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ aborted: true });
    await waitFor(() => ids.every((id) => !alive(id)), 5000, 'grandchild python terminated');
  });

  it('超时会 taskkill 进程树并等待 close；返回 timedOut 后无残留孙进程', async () => {
    const root = workspace(); const { cmd, pids } = scriptPair(root, 'timeout-t');
    const runner = new ChildProcessNotificationRunner({ baseDir: root, execTimeoutMs: 1200 });
    const pending = runner.run(cmd, 45679, 'map', 2);
    const result = await pending;
    expect(result).toMatchObject({ timedOut: true, code: 124 });
    const ids = readPids(pids);
    expect(ids.length).toBeGreaterThan(0);
    await waitFor(() => ids.every((id) => !alive(id)), 5000, 'grandchild python terminated after timeout');
  });
});

describe('NAT-4 回归：不同 mappingId 通知并行，不互相阻塞', () => {
  it('一个永不返回的 mapping 不阻塞其它 mapping；stop 有有限 drain', async () => {
    const root = workspace();
    const calls: number[] = [];
    const runner: NotificationRunner = {
      run(_script, _port, _mapName, mappingId) {
        calls.push(mappingId);
        if (mappingId === 1) return new Promise<NotificationRunnerResult>(() => { /* never settles */ });
        return Promise.resolve({ code: 0 });
      },
    };
    const queue = queueWith(root, runner, { recheckMs: 3_600_000, cancelDrainMs: 100 });
    queue.enqueue('C:\\scripts\\slow.py', 40201, 'slow', 1);
    queue.enqueue('C:\\scripts\\fast.py', 40202, 'fast', 2);
    queue.enqueue('C:\\scripts\\fast2.py', 40203, 'fast2', 3);
    await waitFor(() => calls.includes(2) && calls.includes(3), 1500, 'other mappings did not wait for slow job');
    expect(calls).toContain(1);
    const started = Date.now();
    await queue.stop(120);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
