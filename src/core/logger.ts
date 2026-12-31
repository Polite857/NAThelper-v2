/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { canonicalText, uiText } from '../shared/i18n';
import { LOG_MAX_CHARS } from '../shared/constants';
import type { LogEntry, LogLevel } from '../shared/types';

export class LogStore {
  private entries: LogEntry[] = [];
  private chars = 0;
  private nextSeq = 1;
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  add(text: string, level: LogLevel = 'info'): LogEntry {
    const clean = canonicalText(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trimEnd();
    if (this.chars + clean.length + 64 >= LOG_MAX_CHARS) {
      this.entries = [];
      this.chars = 0;
      const notice: LogEntry = { seq: this.nextSeq++, timestamp: this.now(), text: "日志已达上限，已自动清空，继续记录新内容", level: 'warn' };
      this.entries.push(notice);
      this.chars = notice.text.length + 1;
    }
    const entry: LogEntry = { seq: this.nextSeq++, timestamp: this.now(), text: clean, level };
    this.entries.push(entry);
    this.chars += clean.length + 1;
    return entry;
  }

  all(): LogEntry[] { return this.entries.slice(); }
  since(seq: number): LogEntry[] { return this.entries.filter((entry) => entry.seq > seq); }
  clear(): void { this.entries = []; this.chars = 0; }
  lastSeq(): number { return this.nextSeq - 1; }
  charCount(): number { return this.chars; }
}
