/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { uiText } from '../shared/i18n';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { LogLevel } from '../shared/types';

export interface NotificationRunnerResult { code: number | null; error?: string; timedOut?: boolean; aborted?: boolean; cleanupUnconfirmed?: boolean; }
export interface NotificationRunner {
  run(script: string, port: number, mapName: string, mappingId: number, signal?: AbortSignal): Promise<NotificationRunnerResult>;
}

export interface NotificationJob {
  script: string; port: number; mapName: string; mappingId: number; failures: number; nextDue: number; version: number;
}

export interface NotificationQueueOptions {
  baseDir: string;
  log: (text: string, level?: LogLevel) => void;
  runner?: NotificationRunner;
  recheckMs?: number;
  backoffMs?: number[];
  execTimeoutMs?: number;
  maxJobs?: number;
  now?: () => number;
  fileLog?: boolean;
  onResult?: (mappingId: number, success: boolean, port: number, script: string, detail: string) => void;
  /** cancelMapping 等待被中止任务落地的上限（默认 5000ms）。 */
  cancelDrainMs?: number;
  /** stop() 等待所有在途任务落地的上限（默认 5000ms）。 */
  stopDrainMs?: number;
  /** 不同 mappingId 可同时执行的通知脚本上限（默认 4；同一 mappingId 始终只有一个版本在跑）。 */
  maxConcurrent?: number;
}

export function resolveNotifyScriptPath(input: string, baseDir: string): string | null {
  const text = (input ?? '').trim();
  if (!text) return null;
  return path.isAbsolute(text) ? path.normalize(text) : path.resolve(baseDir, text);
}

export function findAutoNotifyScript(baseDir: string, backendPort: number, localPort: number): string | null {
  const ports = [backendPort];
  if (localPort !== backendPort) ports.push(localPort);
  for (const port of ports) {
    for (const ext of ['.py', '.cmd', '.bat', '.exe']) {
      const candidate = path.join(baseDir, `${port}${ext}`);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* not found */ }
    }
  }
  return null;
}

export interface PythonInterpreter { command: string; prefixArgs: string[]; }

export function findPython(baseDir: string, env: NodeJS.ProcessEnv = process.env): PythonInterpreter | null {
  const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const bundled = path.join(baseDir, 'python.exe');
  if (isFile(bundled)) return { command: bundled, prefixArgs: [] };
  const pathEntries = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, 'python.exe');
    if (isFile(candidate)) return { command: candidate, prefixArgs: [] };
  }
  if (env.LOCALAPPDATA) {
    const root = path.join(env.LOCALAPPDATA, 'Programs', 'Python');
    try {
      for (const dir of fs.readdirSync(root).filter((x) => x.toLowerCase().startsWith('python')).sort().reverse()) {
        const candidate = path.join(root, dir, 'python.exe');
        if (isFile(candidate)) return { command: candidate, prefixArgs: [] };
      }
    } catch { /* 目录不存在 */ }
  }
  for (const dir of pathEntries) {
    const candidate = path.join(dir, 'py.exe');
    if (isFile(candidate)) return { command: candidate, prefixArgs: ['-3'] };
  }
  return null;
}

function killProcessTree(child: ChildProcess, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
    if (process.platform !== 'win32') { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(true); return; }
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (confirmed: boolean) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(confirmed); };
    const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => { try { child.kill(); } catch { /* ignore */ } finish(false); });
    killer.once('close', (code) => finish(code === 0));
    timer = setTimeout(() => { try { killer.kill(); } catch { /* ignore */ } finish(false); }, timeoutMs); timer.unref?.();
  });
}

export class ChildProcessNotificationRunner implements NotificationRunner {
  constructor(private readonly options: { baseDir: string; execTimeoutMs?: number; env?: NodeJS.ProcessEnv; killTimeoutMs?: number }) {}

  async run(script: string, port: number, _mapName: string, _mappingId: number, signal?: AbortSignal): Promise<NotificationRunnerResult> {
    if (signal?.aborted) return { code: -1, aborted: true, error: uiText("通知任务已取消") };
    const timeoutMs = this.options.execTimeoutMs ?? 120_000;
    const env = this.options.env ?? process.env;
    const cwd = this.options.baseDir;
    const ext = path.extname(script).toLowerCase();
    let command: string; let args: string[]; let shell = false;
    if (!fs.existsSync(script)) return { code: -1, error: uiText("通知脚本不存在: {0}", { 0: script }) };
    if (ext === '.exe') {
      command = script; args = [String(port)];
    } else if (ext === '.cmd' || ext === '.bat') {
      command = env.ComSpec || 'cmd.exe';
      // /s 让 cmd 按标准规则去掉最外层引号；脚本路径与端口由 Node 逐个引用，
      // 避免 shell:true 把参数重新拼成未转义的命令行。
      args = ['/d', '/s', '/c', script, String(port)];
    } else {
      const python = findPython(cwd, env);
      if (!python) return { code: -1, error: uiText("找不到 python.exe / py.exe") };
      command = python.command; args = [...python.prefixArgs, script, String(port)];
    }
    return await new Promise<NotificationRunnerResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let closeTimer: NodeJS.Timeout | null = null;
      let child: ChildProcess;
      try { child = spawn(command, args, { cwd, env, windowsHide: true, shell, stdio: 'ignore' }); }
      catch (error) { resolve({ code: -1, error: error instanceof Error ? error.message : String(error) }); return; }
      const finish = (result: NotificationRunnerResult) => {
        if (settled) return; settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (closeTimer) clearTimeout(closeTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const requestStop = (reason: 'timeout' | 'abort') => {
        if (settled || timedOut || aborted) return;
        if (reason === 'timeout') timedOut = true; else aborted = true;
        const killTimeoutMs = this.options.killTimeoutMs ?? 3000;
        // 只 child.kill() 在 Windows 上杀不掉 .cmd 拉起的 python 孙进程；taskkill /T 杀整棵进程树。
        void killProcessTree(child, killTimeoutMs).then((confirmed) => {
          if (!confirmed && !settled) { try { child.kill(); } catch { /* ignore */ } }
        });
        // 结算以 child 'close' 为准；taskkill 自身超时后再留一段等待 close 的时间。
        // 仍不 close 时只能报告 cleanupUnconfirmed，绝不能把兜底当作“已完全清理”。
        closeTimer = setTimeout(() => {
          finish(reason === 'timeout'
            ? { code: 124, timedOut: true, cleanupUnconfirmed: true, error: uiText("执行超时（>{0} 秒），且未能确认通知进程树已退出", { 0: Math.round(timeoutMs / 1000) }) }
            : { code: -1, aborted: true, cleanupUnconfirmed: true, error: uiText("通知任务已取消，但未能确认通知进程树已退出") });
        }, killTimeoutMs + 1500);
        closeTimer.unref?.();
      };
      const onAbort = () => requestStop('abort');
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timeoutTimer = setTimeout(() => requestStop('timeout'), timeoutMs);
      timeoutTimer.unref?.();
      child.once('error', (error) => finish({ code: -1, error: error.message }));
      child.once('close', (code, sig) => {
        if (aborted) { finish({ code: -1, aborted: true, error: uiText("通知任务已取消") }); return; }
        if (timedOut) { finish({ code: 124, timedOut: true, error: uiText("执行超时（>{0} 秒）", { 0: Math.round(timeoutMs / 1000) }) }); return; }
        if (code === 0) finish({ code: 0 });
        else finish({ code: code ?? -1, error: sig ? uiText("被信号 {0} 终止", { 0: sig }) : undefined });
      });
    });
  }
}

function stamp(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

interface InflightNotification {
  controller: AbortController;
  job: NotificationJob;
  version: number;
  promise: Promise<void>;
}

export class NotificationQueue {
  private readonly jobs = new Map<number, NotificationJob>();
  private readonly inflight = new Map<number, InflightNotification>();
  private timer: NodeJS.Timeout | null = null;
  private timerDue = Number.POSITIVE_INFINITY;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;
  private readonly runner: NotificationRunner;
  private readonly now: () => number;
  private readonly recheckMs: number;
  private readonly backoffMs: number[];
  private readonly maxJobs: number;
  private readonly log: (text: string, level?: LogLevel) => void;
  private readonly onResult?: NotificationQueueOptions['onResult'];
  private readonly notifyLogPath: string;
  private readonly fileLog: boolean;
  private readonly cancelDrainMs: number;
  private readonly stopDrainMs: number;
  private readonly maxConcurrent: number;

  constructor(private readonly options: NotificationQueueOptions) {
    this.now = options.now ?? (() => Date.now());
    this.recheckMs = options.recheckMs ?? 10 * 60 * 1000;
    this.backoffMs = options.backoffMs ?? [5000, 15000, 60000, 180000, 600000];
    this.maxJobs = options.maxJobs ?? 16;
    this.log = options.log;
    this.onResult = options.onResult;
    this.fileLog = options.fileLog ?? true;
    this.notifyLogPath = path.join(options.baseDir, 'NAThelper-notify.log');
    this.runner = options.runner ?? new ChildProcessNotificationRunner({ baseDir: options.baseDir, execTimeoutMs: options.execTimeoutMs });
    this.cancelDrainMs = options.cancelDrainMs ?? 5000;
    this.stopDrainMs = options.stopDrainMs ?? 5000;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
  }

  /**
   * 每个 mappingId 只保留一个任务（同一映射的通知脚本/端口始终取最新值）。
   * 入队会提升 job.version 并 abort 当前执行——旧脚本/旧端口的运行结果按 version 丢弃，随后立即按最新配置重跑。
   */
  enqueue(script: string, port: number, mapName: string, mappingId: number): void {
    if (!script || port < 1024 || this.stopped) return;
    const now = this.now();
    let job = this.jobs.get(mappingId);
    if (!job) {
      if (this.jobs.size >= this.maxJobs) {
        let victim: NotificationJob | null = null;
        for (const candidate of this.jobs.values()) {
          if (this.inflight.has(candidate.mappingId)) continue;
          if (!victim || candidate.nextDue < victim.nextDue) victim = candidate;
        }
        if (victim) this.jobs.delete(victim.mappingId);
      }
      job = { script, port, mapName, mappingId, failures: 0, nextDue: now, version: 0 };
      this.jobs.set(mappingId, job);
    } else {
      job.script = script; job.port = port; job.mapName = mapName;
      job.failures = 0; job.nextDue = now;
    }
    job.version++;
    const running = this.inflight.get(mappingId);
    if (running) running.controller.abort();
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    const due = this.now() + Math.max(0, delay);
    if (this.timer && this.timerDue <= due) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDue = due;
    this.timer = setTimeout(() => { this.timer = null; this.timerDue = Number.POSITIVE_INFINITY; this.dispatch(); }, Math.max(0, delay));
    this.timer.unref?.();
  }

  /** 分发器：不同 mappingId 可并行（受 maxConcurrent 限制），同一 mappingId 仍只保留最新任务。 */
  private dispatch(): void {
    if (this.stopped) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; this.timerDue = Number.POSITIVE_INFINITY; }
    const now = this.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const job of [...this.jobs.values()]) {
      if (this.inflight.has(job.mappingId)) continue;
      if (job.nextDue <= now) {
        if (this.inflight.size >= this.maxConcurrent) { earliest = Math.min(earliest, job.nextDue); continue; }
        this.launchJob(job);
      } else earliest = Math.min(earliest, job.nextDue);
    }
    if (earliest < Number.POSITIVE_INFINITY && this.inflight.size < this.maxConcurrent) this.schedule(Math.max(0, earliest - now));
  }

  private launchJob(job: NotificationJob): void {
    const promise = this.runJob(job);
    promise.then(
      () => { if (!this.stopped) this.dispatch(); },
      () => { if (!this.stopped) this.dispatch(); },
    );
  }

  private fileLine(text: string): void {
    if (!this.fileLog) return;
    try {
      const exists = fs.existsSync(this.notifyLogPath);
      if (!exists) fs.writeFileSync(this.notifyLogPath, Buffer.from([0xff, 0xfe]));
      fs.appendFileSync(this.notifyLogPath, Buffer.from(`${stamp(this.now())} ${text}\r\n`, 'utf16le'));
    } catch { /* 持久化通知日志失败不应影响通知或映射 */ }
  }

  private runJob(job: NotificationJob): Promise<void> {
    const version = job.version;
    const script = job.script; const port = job.port; const mapName = job.mapName; const mappingId = job.mappingId;
    const attempt = job.failures + 1;
    const line = uiText("[{0}] 已执行通知脚本(第 {1} 次): 脚本 {2} | 端口 {3}", { 0: mapName, 1: attempt, 2: script, 3: port });
    this.fileLine(line);
    this.log(uiText("[{0}] 执行通知脚本: {1} 端口 {2}", { 0: mapName, 1: script, 2: port }), 'info');
    const controller = new AbortController();
    const record = { controller, job, version, promise: Promise.resolve() } as InflightNotification;
    const promise = (async () => {
      let result: NotificationRunnerResult;
      try { result = await this.runner.run(script, port, mapName, mappingId, controller.signal); }
      catch (error) { result = { code: -1, error: error instanceof Error ? error.message : String(error) }; }
      if (this.inflight.get(mappingId) === record) this.inflight.delete(mappingId);
      const current = this.jobs.get(mappingId);
      // 被取消、被新版本入队取代、或队列已 stop：这次结果一律丢弃，不能写回旧状态或定时重跑。
      if (this.stopped || !current || current !== job || job.version !== version) return;
      const now = this.now();
      const success = !result.error && result.code === 0;
      if (success) {
        current.failures = 0; current.nextDue = now + this.recheckMs;
        this.fileLine(uiText("[{0}] 通知脚本执行成功(退出码 0): 脚本 {1} 端口 {2}；{3} 秒后周期核对重报", { 0: mapName, 1: script, 2: port, 3: Math.round(this.recheckMs / 1000) }));
        this.log(uiText("[{0}] 已执行通知脚本 {1}（端口 {2}，退出码 0）", { 0: mapName, 1: script, 2: port }), 'success');
        this.onResult?.(mappingId, true, port, script, uiText("成功"));
      } else {
        current.failures = Math.min(current.failures + 1, 1_000_000);
        const step = Math.min(current.failures, this.backoffMs.length) - 1;
        current.nextDue = now + (this.backoffMs[Math.max(0, step)] ?? this.backoffMs[this.backoffMs.length - 1] ?? 600000);
        const detail = result.error ?? uiText("退出码 {0}", { 0: result.code ?? uiText("未知") });
        this.fileLine(uiText("[{0}] 通知脚本失败: 脚本 {1} 端口 {2}：{3}（连续失败 {4} 次）", { 0: mapName, 1: script, 2: port, 3: detail, 4: current.failures }));
        this.log(uiText("[{0}] 通知脚本 {1} 执行失败（{2}），将重试", { 0: mapName, 1: script, 2: detail }), 'warn');
        this.onResult?.(mappingId, false, port, script, detail);
      }
    })();
    record.promise = promise;
    this.inflight.set(mappingId, record);
    return promise;
  }

  /** 取消并移除该映射的所有任务：排队项、周期重跑、退避与正在执行的子进程。 */
  async cancelMapping(mappingId: number): Promise<void> {
    this.jobs.delete(mappingId);
    if (this.jobs.size === 0 && this.timer) {
      clearTimeout(this.timer); this.timer = null; this.timerDue = Number.POSITIVE_INFINITY;
    }
    const record = this.inflight.get(mappingId);
    if (!record) return;
    record.controller.abort();
    await Promise.race([
      record.promise.catch(() => undefined),
      new Promise<void>((resolve) => { const timer = setTimeout(resolve, this.cancelDrainMs); timer.unref?.(); }),
    ]);
  }

  snapshot(): NotificationJob[] { return [...this.jobs.values()].map((job) => ({ ...job })); }

  /** 停止队列：中止所有在途任务，并在有限 drain 超时内等它们真正落地（进程树关闭）。 */
  stop(drainMs = this.stopDrainMs): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; this.timerDue = Number.POSITIVE_INFINITY; }
    const records = [...this.inflight.values()];
    for (const record of records) record.controller.abort();
    this.stopPromise = (async () => {
      if (records.length === 0) return;
      await Promise.race([
        Promise.allSettled(records.map((record) => record.promise)),
        new Promise<void>((resolve) => { const timer = setTimeout(resolve, drainMs); timer.unref?.(); }),
      ]);
    })();
    return this.stopPromise;
  }
}
