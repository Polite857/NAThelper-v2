import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore, createDefaultSettings, normalizeSettings } from '../../src/core/settings-store';
import { DEFAULT_BACKEND_HOST, DEFAULT_STUN_TEXT } from '../../src/shared/constants';
import { makeTempWorkspace } from '../helpers/test-utils';

const workspaces: string[] = [];
function fresh(): { root: string; userData: string; scripts: string; file: string } {
  const ws = makeTempWorkspace('nathelper-settings-'); workspaces.push(ws.root);
  return { ...ws, file: path.join(ws.userData, 'settings.json') };
}
afterEach(() => { for (const root of workspaces.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('设置持久化读写', () => {
  it('默认值与 schema 规范化', () => {
    expect(createDefaultSettings(1)).toMatchObject({ version: 1, lastBackendHost: DEFAULT_BACKEND_HOST, lastStun: DEFAULT_STUN_TEXT, lastNotifyScript: '' });
    expect(normalizeSettings(null)).toMatchObject({ version: 1, lastBackendHost: DEFAULT_BACKEND_HOST });
    expect(normalizeSettings({ lastBackendHost: '', mappingNameHistory: ['a', 'A', '', 3, 'b'] }, 2)).toMatchObject({ lastBackendHost: DEFAULT_BACKEND_HOST, mappingNameHistory: ['a', 'b'] });
  });

  it('服务地址、STUN、通知脚本输入落盘，重启后恢复', () => {
    const ws = fresh(); const store = new SettingsStore(ws.file);
    store.patchUiFields({ lastBackendHost: ' 192.168.1.117 ', lastStun: '9.9.9.9:3478', lastNotifyScript: 'scripts\\8685.py' });
    const raw = JSON.parse(fs.readFileSync(ws.file, 'utf8'));
    expect(raw.version).toBe(1); expect(raw.lastBackendHost).toBe(' 192.168.1.117 '); expect(raw.lastStun).toBe('9.9.9.9:3478'); expect(raw.lastNotifyScript).toBe('scripts\\8685.py');
    const reopened = new SettingsStore(ws.file);
    expect(reopened.get()).toMatchObject({ lastBackendHost: '192.168.1.117', lastStun: '9.9.9.9:3478', lastNotifyScript: 'scripts\\8685.py' });
    reopened.patchUiFields({ lastBackendHost: '10.0.0.8' });
    expect(new SettingsStore(ws.file).get().lastBackendHost).toBe('10.0.0.8');
    expect(fs.readdirSync(ws.userData).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('映射名称历史按最近使用排序、大小写去重、跨重启保留', () => {
    const ws = fresh(); const store = new SettingsStore(ws.file);
    store.recordMappingName('Web'); store.recordMappingName('游戏服'); store.recordMappingName('web');
    expect(store.get().mappingNameHistory).toEqual(['web', '游戏服']);
    for (let i = 0; i < 25; i++) store.recordMappingName(`节点-${i}`);
    const reopened = new SettingsStore(ws.file);
    expect(reopened.get().mappingNameHistory.length).toBe(20); expect(reopened.get().mappingNameHistory[0]).toBe('节点-24');
    expect(reopened.get().mappingNameHistory).not.toContain('Web');
  });

  it('通知脚本选择历史与按映射名保存/清除', () => {
    const ws = fresh(); const store = new SettingsStore(ws.file);
    store.recordNotifyScriptInput('60008.py'); store.recordNotifyScriptInput('8685.py'); store.recordNotifyScriptInput('60008.py');
    expect(store.get().lastNotifyScript).toBe('60008.py'); expect(store.get().notifyScriptHistory).toEqual(['60008.py', '8685.py']);
    store.setNotifyScriptForName('MyService', 'C:\\scripts\\service.cmd');
    expect(store.lookupNotifyScriptForName('myservice')).toBe('C:\\scripts\\service.cmd');
    const reopened = new SettingsStore(ws.file); expect(reopened.lookupNotifyScriptForName('MYSERVICE')).toBe('C:\\scripts\\service.cmd');
    reopened.setNotifyScriptForName('MyService', null); expect(reopened.lookupNotifyScriptForName('myService')).toBeNull();
  });

  it('导入旧版 UTF-16LE NAThelper-notify.ini，缺失项才导入', () => {
    const ws = fresh(); const ini = path.join(ws.root, 'NAThelper-notify.ini');
    const body = '60008=C:\\old\\60008.py\r\nXHS-8685=C:\\old\\8685.py\r\n';
    fs.writeFileSync(ini, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]));
    const store = new SettingsStore(ws.file); expect(store.importLegacyNotifyIni(ini)).toBe(2);
    expect(store.lookupNotifyScriptForName('60008')).toBe('C:\\old\\60008.py'); expect(store.lookupNotifyScriptForName('xhs-8685')).toBe('C:\\old\\8685.py');
    expect(store.get().notifyScriptHistory).toContain('C:\\old\\8685.py'); expect(store.importLegacyNotifyIni(ini)).toBe(0);
    expect(new SettingsStore(ws.file).lookupNotifyScriptForName('60008')).toBe('C:\\old\\60008.py');
  });

  it('配置损坏时留备份并使用默认值，之后可正常重写', () => {
    const ws = fresh(); fs.writeFileSync(ws.file, '{ broken json', 'utf8'); const errors: string[] = [];
    const store = new SettingsStore(ws.file, { onError: (message) => errors.push(message) });
    expect(errors.join(' ')).toContain('读取配置失败'); expect(store.get().lastBackendHost).toBe(DEFAULT_BACKEND_HOST);
    expect(fs.readdirSync(ws.userData).some((name) => name.startsWith('settings.json.corrupt-'))).toBe(true);
    store.patchUiFields({ lastBackendHost: '172.16.1.10' }); expect(new SettingsStore(ws.file).get().lastBackendHost).toBe('172.16.1.10');
  });
});
