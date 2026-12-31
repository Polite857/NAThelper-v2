/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { normalizeUiLang, uiText, type UiLang } from '../shared/i18n';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_BACKEND_HOST, DEFAULT_STUN_TEXT, LOG_MAX_CHARS } from '../shared/constants';
import type { PersistedSettings, UiFieldPatch } from '../shared/types';

const HISTORY_LIMIT = 20;
const SCRIPT_HISTORY_LIMIT = 12;
const UI_FIELD_LIMITS: Record<'lastBackendHost' | 'lastStun' | 'lastNotifyScript' | 'lastSniperExternalPort', number> = {
  lastBackendHost: 100,
  lastStun: 160,
  lastNotifyScript: 1024,
  lastSniperExternalPort: 5,
};

export function createDefaultSettings(now = Date.now()): PersistedSettings {
  return {
    version: 1,
    lastBackendHost: DEFAULT_BACKEND_HOST,
    lastStun: DEFAULT_STUN_TEXT,
    lastNotifyScript: '',
    notifyScriptHistory: [],
    mappingNameHistory: [],
    notifyByMappingName: {},
    lastUsePortSniper: false,
    lastSniperExternalPort: '',
    uiLang: 'zh-CN',
    updatedAt: now,
  };
}

function cleanString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function cleanHistory(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const s = item.trim().slice(0, maxLength);
    if (!s) continue;
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeSettings(raw: unknown, now = Date.now()): PersistedSettings {
  const fallback = createDefaultSettings(now);
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Record<string, unknown>;
  const notifyByMappingName: Record<string, string> = {};
  if (r.notifyByMappingName && typeof r.notifyByMappingName === 'object' && !Array.isArray(r.notifyByMappingName)) {
    for (const [name, value] of Object.entries(r.notifyByMappingName as Record<string, unknown>)) {
      if (typeof value !== 'string') continue;
      const cleanName = name.trim().slice(0, 64);
      const cleanValue = value.trim().slice(0, 1024);
      if (cleanName && cleanValue) notifyByMappingName[cleanName] = cleanValue;
    }
  }
  const lastBackendHost = cleanString(r.lastBackendHost, UI_FIELD_LIMITS.lastBackendHost).trim();
  const lastStun = cleanString(r.lastStun, UI_FIELD_LIMITS.lastStun).trim();
  const lastNotifyScript = cleanString(r.lastNotifyScript, UI_FIELD_LIMITS.lastNotifyScript).trim();
  const notifyScriptHistory = cleanHistory(r.notifyScriptHistory, SCRIPT_HISTORY_LIMIT, 1024);
  if (lastNotifyScript && !notifyScriptHistory.some((x) => x.toLowerCase() === lastNotifyScript.toLowerCase())) {
    notifyScriptHistory.unshift(lastNotifyScript);
  }
  return {
    version: 1,
    lastBackendHost: lastBackendHost || fallback.lastBackendHost,
    lastStun: lastStun || fallback.lastStun,
    lastNotifyScript,
    notifyScriptHistory: notifyScriptHistory.slice(0, SCRIPT_HISTORY_LIMIT),
    mappingNameHistory: cleanHistory(r.mappingNameHistory, HISTORY_LIMIT, 64),
    notifyByMappingName,
    lastUsePortSniper: r.lastUsePortSniper === true,
    lastSniperExternalPort: cleanString(r.lastSniperExternalPort, UI_FIELD_LIMITS.lastSniperExternalPort).trim(),
    uiLang: normalizeUiLang(r.uiLang) ?? fallback.uiLang,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : now,
  };
}

export interface SettingsStoreOptions {
  now?: () => number;
  onError?: (message: string) => void;
}

export class SettingsStore {
  private settings: PersistedSettings;
  private readonly now: () => number;
  private readonly onError: (message: string) => void;

  constructor(public readonly filePath: string, options: SettingsStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError ?? (() => undefined);
    this.settings = createDefaultSettings(this.now());
    this.load();
  }

  get(): PersistedSettings {
    return JSON.parse(JSON.stringify(this.settings)) as PersistedSettings;
  }

  load(): PersistedSettings {
    try {
      if (!fs.existsSync(this.filePath)) return (this.settings = createDefaultSettings(this.now()));
      const text = fs.readFileSync(this.filePath, 'utf8');
      this.settings = normalizeSettings(JSON.parse(text), this.now());
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.onError(uiText("读取配置失败（将使用默认值）: {0}", { 0: detail }));
      try {
        if (fs.existsSync(this.filePath)) {
          fs.renameSync(this.filePath, `${this.filePath}.corrupt-${this.now()}`);
        }
      } catch { /* 配置损坏时仍应能启动 */ }
      this.settings = createDefaultSettings(this.now());
    }
    return this.get();
  }

  save(): void {
    this.settings.updatedAt = this.now();
    const dir = path.dirname(this.filePath);
    const temp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify(this.settings, null, 2)}\n`, 'utf8');
      try {
        fs.renameSync(temp, this.filePath);
      } catch {
        // Windows 上目标文件可能被短暂占用；退回覆盖写，保证数据仍能保存。
        fs.copyFileSync(temp, this.filePath);
        fs.rmSync(temp, { force: true });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.onError(uiText("写入配置失败: {0}", { 0: detail }));
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    }
  }

  patchUiFields(patch: UiFieldPatch): PersistedSettings {
    for (const key of Object.keys(UI_FIELD_LIMITS) as (keyof typeof UI_FIELD_LIMITS)[]) {
      const value = patch[key];
      if (typeof value !== 'string') continue;
      (this.settings as unknown as Record<string, unknown>)[key] = value.slice(0, UI_FIELD_LIMITS[key]);
    }
    if (typeof patch.lastUsePortSniper === 'boolean') this.settings.lastUsePortSniper = patch.lastUsePortSniper;
    // 服务地址/STUN 不能因为清空输入而丢掉可用于恢复的上一个有效值。
    if (!this.settings.lastBackendHost.trim()) this.settings.lastBackendHost = DEFAULT_BACKEND_HOST;
    if (!this.settings.lastStun.trim()) this.settings.lastStun = DEFAULT_STUN_TEXT;
    this.save();
    return this.get();
  }

  setUiLang(lang: UiLang): PersistedSettings {
    const normalized = normalizeUiLang(lang);
    if (normalized) this.settings.uiLang = normalized;
    this.save();
    return this.get();
  }

  recordMappingName(name: string): void {
    const clean = name.trim().slice(0, 64);
    if (!clean) return;
    this.settings.mappingNameHistory = [clean, ...this.settings.mappingNameHistory.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, HISTORY_LIMIT);
    this.save();
  }

  recordNotifyScriptInput(rawText: string): void {
    this.settings.lastNotifyScript = rawText.trim().slice(0, UI_FIELD_LIMITS.lastNotifyScript);
    if (this.settings.lastNotifyScript) {
      this.settings.notifyScriptHistory = [this.settings.lastNotifyScript, ...this.settings.notifyScriptHistory.filter((x) => x.toLowerCase() !== this.settings.lastNotifyScript.toLowerCase())].slice(0, SCRIPT_HISTORY_LIMIT);
    }
    this.save();
  }

  lookupNotifyScriptForName(name: string): string | null {
    const target = name.trim().toLowerCase();
    for (const [key, value] of Object.entries(this.settings.notifyByMappingName)) {
      if (key.toLowerCase() === target) return value;
    }
    return null;
  }

  setNotifyScriptForName(name: string, script: string | null): void {
    const cleanName = name.trim().slice(0, 64);
    if (!cleanName) return;
    const existing = Object.keys(this.settings.notifyByMappingName).find((x) => x.toLowerCase() === cleanName.toLowerCase());
    if (existing) delete this.settings.notifyByMappingName[existing];
    if (script && script.trim()) this.settings.notifyByMappingName[cleanName] = script.trim().slice(0, 1024);
    this.save();
  }

  /** 读取旧 C 版 NAThelper-notify.ini（UTF-16LE，每行 映射名=脚本路径），只导入缺失项。 */
  importLegacyNotifyIni(filePath: string): number {
    try {
      if (!fs.existsSync(filePath)) return 0;
      const buf = fs.readFileSync(filePath);
      const text = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
        ? buf.subarray(2).toString('utf16le')
        : buf.toString('utf8').replace(/^\uFEFF/, '');
      let added = 0;
      for (const rawLine of text.split(/\r?\n/)) {
        const eq = rawLine.indexOf('=');
        if (eq <= 0) continue;
        const name = rawLine.slice(0, eq).trim();
        const script = rawLine.slice(eq + 1).trim();
        if (!name || !script) continue;
        if (this.lookupNotifyScriptForName(name) === null) {
          this.settings.notifyByMappingName[name] = script.slice(0, 1024);
          if (!this.settings.notifyScriptHistory.some((x) => x.toLowerCase() === script.toLowerCase())) {
            this.settings.notifyScriptHistory.push(script);
          }
          added++;
        }
      }
      if (added > 0) {
        this.settings.notifyScriptHistory = this.settings.notifyScriptHistory.slice(0, SCRIPT_HISTORY_LIMIT);
        this.save();
      }
      return added;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.onError(uiText("导入旧版通知配置失败: {0}", { 0: detail }));
      return 0;
    }
  }
}

export const SETTINGS_FILE_NAME = 'settings.json';
export const SETTINGS_MAX_CHARS = LOG_MAX_CHARS;
