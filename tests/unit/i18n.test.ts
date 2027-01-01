/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { EN } from '../../src/shared/i18n-en';
import { UI_ZH } from '../../src/shared/i18n-ui';
import { canonicalText, getUiLang, initUiLang, langFromLcid, langFromLocale, missingEnglishKeys, normalizeUiLang, resolveUiLang, setUiLang, t, uiText } from '../../src/shared/i18n';
import { SettingsStore } from '../../src/core/settings-store';
import { Engine } from '../../src/core/engine';

const root = path.resolve(__dirname, '..', '..');
const CJK = /[\u4e00-\u9fff]/;

function collectUiTextKeys(): string[] {
  const keys = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !['i18n.ts', 'i18n-en.ts', 'i18n-ui.ts'].includes(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        const re = /\buiText\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) keys.add(m[2].replace(/\\n/g, '\n').replace(/\\"/g, '"'));
      }
    }
  };
  walk(path.join(root, 'src'));
  return [...keys];
}

describe('i18n 简体中文 / 英语切换', () => {
  afterEach(() => setUiLang('zh-CN'));

  it('识别语言代码与 LCID / locale', () => {
    expect(normalizeUiLang('zh-CN')).toBe('zh-CN');
    expect(normalizeUiLang('zh-TW')).toBe('zh-CN');
    expect(normalizeUiLang('en')).toBe('en');
    expect(normalizeUiLang('en-US')).toBe('en');
    expect(normalizeUiLang('fr-FR')).toBeNull();
    expect(langFromLocale('zh-CN')).toBe('zh-CN');
    expect(langFromLocale('en-GB')).toBe('en');
    expect(langFromLcid('00000804')).toBe('zh-CN');
    expect(langFromLcid('2052')).toBe('zh-CN');
    expect(langFromLcid('1028')).toBe('zh-CN');
    expect(langFromLcid('1033')).toBe('en');
  });

  it('优先级：环境变量 / 命令行 > 设置 > ui-lang.txt > 系统语言', () => {
    expect(resolveUiLang({ env: 'en', settings: 'zh-CN', file: 'zh-CN', system: 'zh-CN' })).toBe('en');
    expect(resolveUiLang({ args: ['--lang=en'], settings: 'zh-CN', system: 'zh-CN' })).toBe('en');
    expect(resolveUiLang({ settings: 'en', file: 'zh-CN', system: 'zh-CN' })).toBe('en');
    expect(resolveUiLang({ file: 'en', system: 'zh-CN' })).toBe('en');
    expect(resolveUiLang({ system: 'zh-CN' })).toBe('zh-CN');
    expect(resolveUiLang({ system: 'en-US' })).toBe('en');
    expect(resolveUiLang({ system: 'fr-FR' })).toBe('zh-CN');
  });

  it('中英文文案与占位符重排', () => {
    setUiLang('zh-CN');
    expect(uiText('添加映射失败: {0}', { 0: 'bad' })).toBe('添加映射失败: bad');
    setUiLang('en');
    expect(uiText('添加映射失败: {0}', { 0: 'bad' })).toBe('Failed to add mapping: bad');
    expect(uiText('[{0}] 通知脚本已设置为 {1}{2}', { 0: 'Web', 1: 'a.cmd', 2: ' (missing)' }))
      .toBe('[Web] Notification script set to a.cmd (missing)');
    expect(t('ui.html.1')).toBe('NAThelper · NAT Traversal Mapping Assistant');
    expect(getUiLang()).toBe('en');
  });

  it('全部源码中文文案均有英文翻译且英文不含汉字', () => {
    const keys = collectUiTextKeys();
    expect(keys.length).toBeGreaterThan(400);
    expect(missingEnglishKeys(keys)).toEqual([]);
    expect(missingEnglishKeys(Object.keys(UI_ZH))).toEqual([]);
    for (const key of keys) {
      expect(CJK.test(EN[key])).toBe(false);
      const placeholders = [...key.matchAll(/\{(\d+)\}/g)].map((m) => m[1]);
      const enPlaceholders = [...EN[key].matchAll(/\{(\d+)\}/g)].map((m) => m[1]);
      expect(enPlaceholders.sort()).toEqual(placeholders.sort());
    }
    for (const key of Object.keys(UI_ZH)) {
      // 语言切换按钮上的「简体中文」是语言自称，按惯例保留本地文字。
      if (key === 'ui.html.4') { expect(EN[key]).toBe('简体中文'); continue; }
      expect(CJK.test(EN[key])).toBe(false);
    }
  });

  it('语言选择持久化到 settings.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nathelper-i18n-'));
    try {
      const store = new SettingsStore(path.join(dir, 'settings.json'));
      expect(store.get().uiLang).toBe('zh-CN');
      store.setUiLang('en');
      expect(new SettingsStore(path.join(dir, 'settings.json')).get().uiLang).toBe('en');
      store.setUiLang('zh-CN');
      expect(new SettingsStore(path.join(dir, 'settings.json')).get().uiLang).toBe('zh-CN');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('Engine.setUiLang 拒绝不支持的语言代码且不改动已有设置', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nathelper-i18n-bad-'));
    const store = new SettingsStore(path.join(dir, 'settings.json'));
    store.setUiLang('en');
    setUiLang('en');
    const engine = new Engine({ store, baseDir: dir });
    try {
      const bad = engine.setUiLang('fr-FR');
      expect(bad.ok).toBe(false);
      expect(store.get().uiLang).toBe('en');
      expect(getUiLang()).toBe('en');
      const good = engine.setUiLang('zh-CN');
      expect(good.ok).toBe(true);
      expect(store.get().uiLang).toBe('zh-CN');
      expect(getUiLang()).toBe('zh-CN');
    } finally {
      await engine.shutdown();
      setUiLang('zh-CN');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initUiLang 初始化全局语言', () => {
    expect(initUiLang({ env: 'en', system: 'zh-CN' })).toBe('en');
    expect(uiText('运行中')).toBe('Running');
    setUiLang('zh-CN');
  });
  it('已代入占位符的日志在切换语言后可整句重译', () => {
    setUiLang('zh-CN');
    const zh = uiText('NAThelper {0} 已启动（TypeScript / 本机 Node 本地服务版）', { 0: '2.0.1' });
    setUiLang('en');
    const en = uiText(zh);
    expect(en).toBe('NAThelper 2.0.1 started (TypeScript / local Node service)');
    expect(canonicalText(en)).toBe(zh);
    setUiLang('zh-CN');
    expect(uiText(canonicalText(en))).toBe(zh);
  });
});
