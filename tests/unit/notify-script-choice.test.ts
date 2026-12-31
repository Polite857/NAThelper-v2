import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../../src/core/engine';
import { SettingsStore } from '../../src/core/settings-store';
import { findPython, type NotificationRunner, type NotificationRunnerResult } from '../../src/core/notification';
import type { Protocol } from '../../src/shared/types';
import { LocalStunServer, getFreeUdpPort, makeTempWorkspace, sleep, waitFor } from '../helpers/test-utils';

class RecordingRunner implements NotificationRunner {
  calls: { script: string; port: number; mappingId: number; signal?: AbortSignal }[] = [];
  async run(script: string, port: number, _mapName: string, mappingId: number, signal?: AbortSignal): Promise<NotificationRunnerResult> {
    this.calls.push({ script, port, mappingId, signal }); return { code: 0 };
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } } });

function makeEngine(ws: { userData: string; scripts: string }, stun: LocalStunServer, runner: NotificationRunner): Engine {
  const store = new SettingsStore(path.join(ws.userData, 'settings.json'));
  store.patchUiFields({ lastStun: stun.endpoint });
  const engine = new Engine({
    store, baseDir: ws.scripts, upnp: null, keeper: { enabled: false },
    notify: { runner, recheckMs: 3_600_000, fileLog: false, execTimeoutMs: 8000 },
    tickMs: 20, udpKeepaliveMs: 1000, tcpKeepaliveMs: 1000, retryMs: 100, btSweepMs: 60,
    udpSessionIdleMs: 5000, upnpRenewMs: 3_600_000, upnpRetryMs: 3_600_000,
  });
  cleanups.push(async () => { await engine.shutdown(); });
  return engine;
}

function input(protocol: Protocol, localPort: number, backendPort: number, stun: LocalStunServer, extra: Record<string, unknown> = {}) {
  return { protocol, localPort: String(localPort), backendHost: '127.0.0.1', backendPort: String(backendPort), name: 'notification-choice-test',
    stun: stun.endpoint, useUpnp: false, notifyScript: '', btGuard: false, proxyProtocol: false, proxyV1: false, ...extra };
}

function writeCmd(dir: string, name: string, marker: string, description: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `@echo off\r\nrem ${description}\r\necho ${marker}:%1>>"%~dp0calls.txt"\r\n`, 'utf8');
  return file;
}

describe('通知脚本选择：列表、立即生效、校验失败不改当前配置、重启持久化', () => {
  it('列出名称/说明/路径和当前选择；A→通知；切到 B 立即重跑；非法选择不破坏 B；重启仍为 B', async () => {
    const ws = makeTempWorkspace('nathelper-script-choice-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
    const scriptA = writeCmd(ws.scripts, 'notify-a.cmd', 'A', 'Alpha 通知脚本说明');
    const scriptB = writeCmd(ws.scripts, 'notify-b.cmd', 'B', 'Beta 通知脚本说明');
    const runner = new RecordingRunner();
    const engine = makeEngine(ws, stun, runner);
    const localPort = await getFreeUdpPort(); const backendPort = await getFreeUdpPort();
    const add = engine.addMapping(input('udp', localPort, backendPort, stun, { notifyScript: 'notify-a.cmd', name: 'choice-test' }));
    expect(add.ok).toBe(true); const id = add.value!;
    await waitFor(() => engine.mappingViews()[0]?.mappingReady, 4000, 'mapping ready');
    await waitFor(() => runner.calls.length >= 1, 2000, 'script A notification');
    expect(runner.calls[0].script).toBe(scriptA);

    const choices = engine.getNotifyScriptChoices(id);
    expect(choices.ok).toBe(true); expect(choices.value).toBeTruthy();
    expect(choices.value!.mappingId).toBe(id); expect(choices.value!.mappingName).toBe('choice-test');
    expect(choices.value!.configuredPath).toBe(scriptA); expect(choices.value!.source).toBe('configured');
    const optionA = choices.value!.options.find((o) => o.name === 'notify-a.cmd')!;
    const optionB = choices.value!.options.find((o) => o.name === 'notify-b.cmd')!;
    expect(optionA).toMatchObject({ path: scriptA, description: 'Alpha 通知脚本说明', exists: true, valid: true, selected: true, current: true });
    expect(optionB).toMatchObject({ path: scriptB, description: 'Beta 通知脚本说明', exists: true, valid: true, selected: false, current: false });
    expect(choices.value!.options.some((o) => o.isAuto && o.name.includes('自动'))).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(optionA, 'content')).toBe(false); // 只返回元数据，不返回可编辑源码

    const startedAt = engine.mappingViews()[0].startTime;
    expect(engine.applyNotifyScript(id, 'notify-b.cmd')).toEqual({ ok: true });
    await waitFor(() => runner.calls.length >= 2, 2000, 'script B notification');
    expect(runner.calls[runner.calls.length - 1].script).toBe(scriptB);
    expect(engine.mappingViews()[0].startTime).toBe(startedAt); // 没有重启已有映射
    expect(engine.mappingViews()[0].statusKind).toBe('running');
    const afterSwitch = engine.getNotifyScriptChoices(id).value!;
    expect(afterSwitch.configuredPath).toBe(scriptB); expect(afterSwitch.effectivePath).toBe(scriptB);
    expect(afterSwitch.options.find((o) => o.name === 'notify-b.cmd')!.selected).toBe(true);
    expect(afterSwitch.options.find((o) => o.name === 'notify-a.cmd')!.selected).toBe(false);
    expect(engine.getNotifyScriptChoices(null).value!.configuredPath).toBe(scriptB);

    // 后续新的（手动测试）通知也必须使用新脚本。
    const beforeManual = runner.calls.length;
    expect(engine.testNotifyScript(id)).toEqual({ ok: true });
    await waitFor(() => runner.calls.length > beforeManual, 2000, 'manual notification after switch');
    expect(runner.calls[runner.calls.length - 1].script).toBe(scriptB);

    // 不存在 / 空文件 / 不支持的扩展名：明确报错，当前 B 与通知队列都不变。
    const beforeInvalid = runner.calls.length;
    const missing = engine.applyNotifyScript(id, path.join(ws.scripts, 'missing.cmd'));
    expect(missing.ok).toBe(false); expect(missing.error ?? '').toContain('不存在');
    const emptyFile = path.join(ws.scripts, 'empty.cmd'); fs.writeFileSync(emptyFile, '');
    const empty = engine.applyNotifyScript(id, emptyFile);
    expect(empty.ok).toBe(false); expect(empty.error ?? '').toContain('为空');
    const textFile = path.join(ws.scripts, 'notes.txt'); fs.writeFileSync(textFile, 'not a script');
    const wrongExt = engine.applyNotifyScript(id, textFile);
    expect(wrongExt.ok).toBe(false); expect(wrongExt.error ?? '').toContain('类型');
    await sleep(120);
    expect(runner.calls.length).toBe(beforeInvalid);
    expect(engine.getNotifyScriptChoices(id).value!.configuredPath).toBe(scriptB);
    expect(engine.getNotifyScriptChoices(id).value!.options.find((o) => o.name === 'empty.cmd')!.valid).toBe(false);
    const missingCandidate = engine.getNotifyScriptChoices(id).value!.options.find((o) => o.name === 'missing.cmd');
    expect(missingCandidate).toBeUndefined(); // 从未选中的缺失路径不会伪造出现在目录列表

    // 空的“自动按端口查找”是合法选择，不会报错；随后可以再选回 B。
    expect(engine.applyNotifyScript(id, '')).toEqual({ ok: true });
    expect(engine.getNotifyScriptChoices(id).value!.configuredPath).toBe('');
    expect(engine.getNotifyScriptChoices(id).value!.options.find((o) => o.isAuto)!.selected).toBe(true);
    expect(engine.applyNotifyScript(id, scriptB)).toEqual({ ok: true });

    const py = path.join(ws.scripts, 'bad-syntax.py'); fs.writeFileSync(py, 'def broken(:\n  pass\n');
    if (findPython(ws.scripts)) {
      const badSyntax = engine.applyNotifyScript(id, py);
      expect(badSyntax.ok).toBe(false); expect(badSyntax.error ?? '').toMatch(/语法/);
      expect(engine.getNotifyScriptChoices(id).value!.configuredPath).toBe(scriptB);
    }

    // 持久化：磁盘上的 lastNotifyScript 与按映射名保存的路径都是 B。
    const store = new SettingsStore(path.join(ws.userData, 'settings.json'));
    expect(store.get().lastNotifyScript).toBe(scriptB);
    expect(store.lookupNotifyScriptForName('choice-test')).toBe(scriptB);

    // 重启：新 Engine 用同一 settings；新建映射的默认选择仍是 B，并真实执行 B。
    await engine.shutdown();
    const restarted = makeEngine(ws, stun, runner);
    const restartedDefault = restarted.getNotifyScriptChoices(null).value!;
    expect(restartedDefault.configuredPath).toBe(scriptB);
    expect(restartedDefault.options.find((o) => o.selected)!.name).toBe('notify-b.cmd');
    const callsBeforeRestartAdd = runner.calls.length;
    const again = restarted.addMapping(input('udp', await getFreeUdpPort(), await getFreeUdpPort(), stun, { notifyScript: restartedDefault.configuredPath, name: 'choice-after-restart' }));
    expect(again.ok).toBe(true);
    await waitFor(() => restarted.mappingViews()[0]?.mappingReady, 4000, 'restarted mapping ready');
    await waitFor(() => runner.calls.length > callsBeforeRestartAdd, 2000, 'script after restart');
    expect(runner.calls[runner.calls.length - 1].script).toBe(scriptB);
  });

  it('默认（未选映射）选择更改为持久化；目录变更后重新读取列表会反映缺失脚本', async () => {
    const ws = makeTempWorkspace('nathelper-script-default-'); cleanups.push(() => fs.rmSync(ws.root, { recursive: true, force: true }));
    const stun = await LocalStunServer.start(); cleanups.push(() => stun.close());
    const scriptA = writeCmd(ws.scripts, 'notify-a.cmd', 'A', '默认 A 说明');
    const runner = new RecordingRunner(); const engine = makeEngine(ws, stun, runner);
    const before = engine.getNotifyScriptChoices(null).value!;
    expect(before.configuredPath).toBe('');
    expect(before.options.find((o) => o.isAuto)!.selected).toBe(true);
    expect(before.options.find((o) => o.name === 'notify-a.cmd')!.description).toBe('默认 A 说明');
    engine.updateUiFields({ lastNotifyScript: scriptA, lastUsePortSniper: true, lastSniperExternalPort: '56008' });
    const selected = engine.getNotifyScriptChoices(null).value!;
    expect(selected.configuredPath).toBe(scriptA);
    expect(selected.options.find((o) => o.selected)!.name).toBe('notify-a.cmd');
    const reloaded = new SettingsStore(path.join(ws.userData, 'settings.json')).get();
    expect(reloaded).toMatchObject({ lastNotifyScript: scriptA, lastUsePortSniper: true, lastSniperExternalPort: '56008' });
    fs.rmSync(scriptA);
    const afterDelete = engine.getNotifyScriptChoices(null).value!;
    const missing = afterDelete.options.find((o) => o.path.toLowerCase() === scriptA.toLowerCase())!;
    expect(missing).toBeTruthy(); expect(missing.exists).toBe(false); expect(missing.valid).toBe(false);
    expect(missing.error ?? '').toContain('不存在');
  });
});
