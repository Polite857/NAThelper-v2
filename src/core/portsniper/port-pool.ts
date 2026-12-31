/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
export interface PortPoolAcquireResult { port: number | null; waitMs: number; }

/** 带冷却的本地端口池：刚关闭/释放的本地端口在冷却结束前不重复使用，避免过早复用拿到旧 NAT 映射。 */
export class LocalPortPool {
  private cursor: number;
  private readonly blocked = new Set<number>();
  private readonly lastUsed = new Map<number, number>();
  private readonly span: number;
  private readonly now: () => number;

  constructor(public readonly start: number, public readonly end: number, private readonly cooldownMs: number, randomize = true, now: () => number = Date.now) {
    this.span = end - start + 1;
    this.now = now;
    this.cursor = start + (randomize && this.span > 1 ? Math.floor(Math.random() * this.span) : 0);
  }

  block(port: number): void {
    if (Number.isInteger(port) && port >= this.start && port <= this.end) this.blocked.add(port);
  }

  /** 取一个不在冷却/黑名单的端口并记录本次使用时间；返回 null 时用 cooldownWaitMs 等待后重试。 */
  acquire(): PortPoolAcquireResult {
    const now = this.now();
    if (this.blocked.size >= this.span) return { port: null, waitMs: 0 };
    for (let attempt = 0; attempt < this.span; attempt++) {
      const candidate = this.cursor;
      this.cursor = candidate >= this.end ? this.start : candidate + 1;
      if (this.blocked.has(candidate)) continue;
      const last = this.lastUsed.get(candidate);
      if (last !== undefined && now - last < this.cooldownMs) continue;
      this.lastUsed.set(candidate, now);
      return { port: candidate, waitMs: 0 };
    }
    return { port: null, waitMs: this.cooldownWaitMs() };
  }

  cooldownWaitMs(): number {
    const now = this.now();
    let shortest = Number.POSITIVE_INFINITY;
    for (const [port, last] of this.lastUsed) {
      if (this.blocked.has(port)) continue;
      const wait = this.cooldownMs - (now - last);
      if (wait > 0 && wait < shortest) shortest = wait;
    }
    return Number.isFinite(shortest) ? Math.max(1, shortest) : 0;
  }

  get blockedCount(): number { return this.blocked.size; }
}
