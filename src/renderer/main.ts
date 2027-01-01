/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
import { canonicalText, getUiLang, onUiLangChange, setUiLang, t, uiText, type UiLang } from '../shared/i18n';
import './styles.css';
import { APP_VERSION, DEFAULT_BACKEND_HOST, DEFAULT_STUN_TEXT } from '../shared/constants';
import type { ActionResult, AddMappingInput, BlacklistRuleView, Bootstrap, ConnectionView, LiveState, LogEntry, MappingView, NotifyScriptChoices, NotifyScriptOption, PersistedSettings, PortCheckResult, Protocol, UiFieldPatch } from '../shared/types';
import { createHttpApi } from './http-api';

// 独立 WebView2 外壳不再提供 Electron preload，界面统一走带令牌的本机 HTTP API。
const api = createHttpApi();

function $<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(uiText("界面缺少元素 #{0}", { 0: id }));
  return node as T;
}

const stunInput = $<HTMLInputElement>('stun-input');
const upnpToggle = $<HTMLInputElement>('upnp-toggle');
const localPort = $<HTMLInputElement>('local-port');
const backendHost = $<HTMLInputElement>('backend-host');
const backendPort = $<HTMLInputElement>('backend-port');
const mappingName = $<HTMLInputElement>('mapping-name');
const notifyChooseBtn = $<HTMLButtonElement>('notify-choose-btn');
const notifyPickName = $<HTMLElement>('notify-pick-name');
const notifyPickDesc = $<HTMLSpanElement>('notify-pick-desc');
const notifyPickPath = $<HTMLElement>('notify-pick-path');
const mappingNotifyBtn = $<HTMLButtonElement>('mapping-notify-btn');
const usePortSniper = $<HTMLInputElement>('use-portsniper');
const sniperFields = $<HTMLDivElement>('sniper-fields');
const sniperExternalPort = $<HTMLInputElement>('sniper-external-port');
const sniperServiceNote = $<HTMLDivElement>('sniper-service-note');
const sniperProbeProto = $<HTMLSelectElement>('sniper-probe-proto');
const sniperProbeBtn = $<HTMLButtonElement>('sniper-probe-btn');
const sniperProbeResult = $<HTMLDivElement>('sniper-probe-result');
const btGuard = $<HTMLInputElement>('bt-guard');
const proxyProtocol = $<HTMLInputElement>('proxy-protocol');
const proxyV1 = $<HTMLInputElement>('proxy-v1');
const mappingForm = $<HTMLFormElement>('mapping-form');
const addMappingBtn = $<HTMLButtonElement>('add-mapping');
const formFeedback = $<HTMLDivElement>('form-feedback');
const stunHelp = $<HTMLSpanElement>('stun-help');
const mappingRows = $<HTMLTableSectionElement>('mapping-rows');
const mappingTable = mappingRows.closest('table') as HTMLTableElement;
const mappingEmpty = $<HTMLDivElement>('mapping-empty');
const mappingCountLabel = $<HTMLSpanElement>('mapping-count-label');
const startBtn = $<HTMLButtonElement>('start-btn');
const stopBtn = $<HTMLButtonElement>('stop-btn');
const deleteBtn = $<HTMLButtonElement>('delete-btn');
const stopAllBtn = $<HTMLButtonElement>('stop-all-btn');
const connectionBtn = $<HTMLButtonElement>('connection-btn');
const btToggleBtn = $<HTMLButtonElement>('bt-toggle-btn');
const blacklistBtn = $<HTMLButtonElement>('blacklist-btn');
const blacklistCount = $<HTMLSpanElement>('blacklist-count');
const clearLogBtn = $<HTMLButtonElement>('clear-log-btn');
const portcheckPort = $<HTMLInputElement>('portcheck-port');
const portcheckProto = $<HTMLSelectElement>('portcheck-proto');
const portcheckBtn = $<HTMLButtonElement>('portcheck-btn');
const portcheckResult = $<HTMLDivElement>('portcheck-result');
const nameHistory = $<HTMLDataListElement>('name-history');
const nameChips = $<HTMLDivElement>('name-chips');
const logsEl = $<HTMLDivElement>('logs');
const logCount = $<HTMLSpanElement>('log-count');
const connectionsDialog = $<HTMLDialogElement>('connections-dialog');
const connectionsRows = $<HTMLTableSectionElement>('connections-rows');
const connectionsEmpty = $<HTMLDivElement>('connections-empty');
const connectionsTitle = $<HTMLHeadingElement>('connections-title');
const connectionsSubtitle = $<HTMLParagraphElement>('connections-subtitle');
const blacklistDialog = $<HTMLDialogElement>('blacklist-dialog');
const blacklistForm = $<HTMLFormElement>('blacklist-form');
const blacklistInput = $<HTMLInputElement>('blacklist-input');
const blacklistRows = $<HTMLTableSectionElement>('blacklist-rows');
const blacklistEmpty = $<HTMLDivElement>('blacklist-empty');
const blacklistFeedback = $<HTMLDivElement>('blacklist-feedback');
const blacklistSummary = $<HTMLSpanElement>('blacklist-summary');
const toastStack = $<HTMLDivElement>('toast-stack');
const tutorialDialog = $<HTMLDialogElement>('startup-tutorial');
const notifyDialog = $<HTMLDialogElement>('notify-dialog');
const notifyDialogTitle = $<HTMLHeadingElement>('notify-dialog-title');
const notifyDialogSub = $<HTMLParagraphElement>('notify-dialog-sub');
const notifyDialogCurrent = $<HTMLDivElement>('notify-dialog-current');
const notifyDialogList = $<HTMLDivElement>('notify-option-list');
const notifyDialogFeedback = $<HTMLDivElement>('notify-dialog-feedback');
const notifyDialogStatus = $<HTMLSpanElement>('notify-dialog-status');
const notifyDialogReload = $<HTMLButtonElement>('notify-dialog-reload');
const notifyDialogTest = $<HTMLButtonElement>('notify-dialog-test');
const notifyDialogApply = $<HTMLButtonElement>('notify-dialog-apply');

let settings: PersistedSettings | null = null;
let mappings: MappingView[] = [];
let blacklist: BlacklistRuleView[] = [];
let logs: LogEntry[] = [];
let lastSeq = 0;
let nowMs = Date.now();
let selectedId: number | null = null;
let selectedProtocol: Protocol = 'udp';
let connectionOpenId: number | null = null;
let pollInFlight = false;
let pollFailures = 0;
let pollBackoffUntil = 0;
let lastNameHistorySignature = '';
let notifyDraftPath = '';
let notifyDraftChoices: NotifyScriptChoices | null = null;
let notifyDraftToken = 0;
let notifyDialogMappingId: number | null = null;
let notifyDialogChoices: NotifyScriptChoices | null = null;
let notifyDialogChosen: string | null = null;
let notifyDialogBusy = false;
let notifyDialogToken = 0;

type ToastKind = 'info' | 'error';
function toast(message: string, kind: ToastKind = 'info'): void {
  const node = document.createElement('div');
  node.className = `toast${kind === 'error' ? ' error' : ''}`;
  node.textContent = message;
  toastStack.append(node);
  window.setTimeout(() => { node.classList.add('leaving'); window.setTimeout(() => node.remove(), 220); }, 3300);
}

function setFormFeedback(message: string, ok = false): void {
  formFeedback.textContent = message; formFeedback.classList.toggle('ok', ok);
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value; let index = -1;
  do { n /= 1024; index++; } while (n >= 1024 && index < units.length - 1);
  return `${n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[index]}`;
}

function pad2(n: number): string { return String(n).padStart(2, '0'); }
function clockText(timestamp: number): string { const d = new Date(timestamp); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; }
function dateTimeText(timestamp: number): string { const d = new Date(timestamp); return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())} ${clockText(timestamp)}`; }
function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return uiText("{0} 秒", { 0: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return uiText("{0} 分 {1} 秒", { 0: minutes, 1: seconds % 60 });
  const hours = Math.floor(minutes / 60);
  return uiText("{0} 时 {1} 分", { 0: hours, 1: minutes % 60 });
}
function agoText(timestamp: number | null, now: number): string {
  if (!timestamp) return '—';
  const s = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (s < 2) return uiText("刚刚");
  if (s < 60) return uiText("{0} 秒前", { 0: s });
  const m = Math.floor(s / 60);
  if (m < 60) return uiText("{0} 分前", { 0: m });
  return uiText("{0} 时前", { 0: Math.floor(m / 60) });
}
function isActiveMapping(m: MappingView): boolean { return m.statusKind === 'running' || m.statusKind === 'starting' || m.statusKind === 'waiting'; }
function selectedMapping(): MappingView | null { return mappings.find((m) => m.id === selectedId) ?? null; }
function statusClass(kind: MappingView['statusKind']): string { return kind === 'idle' ? 'status-idle' : `status-${kind}`; }
function basename(input: string): string { const parts = input.split(/[\\/]/); return parts[parts.length - 1] || input; }

function makeEl<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el;
}

const MAX_LIVE_LOGS = 2500;

function makeLogRow(entry: LogEntry): HTMLDivElement {
  const row = makeEl('div', `log-line ${entry.level}`);
  const time = makeEl('span', 'log-time', clockText(entry.timestamp)); time.title = dateTimeText(entry.timestamp);
  const mark = makeEl('span', 'log-mark');
  const text = makeEl('span', 'log-text', entry.text);
  row.append(time, mark, text);
  return row;
}

function appendLogEntries(entries: LogEntry[], scroll: boolean): void {
  if (entries.length === 0) return;
  const follow = logsEl.scrollHeight - logsEl.scrollTop - logsEl.clientHeight < 70;
  for (const entry of entries) logsEl.append(makeLogRow(entry));
  logCount.textContent = uiText("{0} 条", { 0: logs.length });
  if (scroll || follow) logsEl.scrollTop = logsEl.scrollHeight;
}

function renderAllLogs(): void {
  if (logs.length > MAX_LIVE_LOGS) logs = logs.slice(logs.length - MAX_LIVE_LOGS);
  logsEl.replaceChildren();
  if (logs.length === 0) { logsEl.append(makeEl('div', 'log-placeholder', uiText("暂无运行日志"))); logCount.textContent = uiText("0 条"); return; }
  appendLogEntries(logs, true);
}

function addLiveLogs(entries: LogEntry[]): void {
  if (entries.length === 0) return;
  const follow = logsEl.scrollHeight - logsEl.scrollTop - logsEl.clientHeight < 70;
  const placeholder = logsEl.querySelector('.log-placeholder'); if (placeholder) placeholder.remove();
  for (const entry of entries) {
    lastSeq = Math.max(lastSeq, entry.seq);
    if (canonicalText(entry.text).startsWith('日志已达上限，已自动清空')) {
      // 服务端重置日志时内存数组和 DOM 必须一起清空（只清数组会留下永远删不掉的旧节点）。
      logs = [];
      logsEl.replaceChildren();
    }
    logs.push(entry);
    logsEl.append(makeLogRow(entry));
  }
  if (logs.length > MAX_LIVE_LOGS) {
    const drop = logs.length - MAX_LIVE_LOGS;
    logs.splice(0, drop);
    for (let i = 0; i < drop; i++) logsEl.firstElementChild?.remove();
  }
  logCount.textContent = uiText("{0} 条", { 0: logs.length });
  if (follow) logsEl.scrollTop = logsEl.scrollHeight;
}

function renderHistory(): void {
  if (!settings) return;
  const nameSig = JSON.stringify(settings.mappingNameHistory);
  if (nameSig !== lastNameHistorySignature) {
    lastNameHistorySignature = nameSig;
    nameHistory.replaceChildren(); nameChips.replaceChildren();
    for (const name of settings.mappingNameHistory) {
      const option = document.createElement('option'); option.value = name; nameHistory.append(option);
    }
    for (const name of settings.mappingNameHistory.slice(0, 6)) {
      const chip = makeEl('button', 'history-chip', name); chip.type = 'button'; chip.title = uiText("填入名称：{0}", { 0: name });
      chip.addEventListener('click', () => { mappingName.value = name; mappingName.focus(); });
      nameChips.append(chip);
    }
  }
}

function renderStats(): void {
  const active = mappings.filter(isActiveMapping).length;
  const ready = mappings.filter((m) => m.mappingReady).length;
  const traffic = mappings.reduce((sum, m) => sum + m.bytesIn + m.bytesOut, 0);
  $<HTMLElement>('stat-running').textContent = String(active);
  $<HTMLElement>('stat-total').textContent = uiText("共 {0} 个", { 0: mappings.length });
  $<HTMLElement>('stat-traffic').textContent = formatBytes(traffic);
  $<HTMLElement>('stat-public').textContent = String(ready);
  $<HTMLElement>('top-count').textContent = uiText("{0} 个映射 · {1} 个运行", { 0: mappings.length, 1: active });
  $<HTMLElement>('top-status').textContent = pollFailures > 0 ? uiText("与主进程通信中断") : (active > 0 ? uiText("映射守护中") : uiText("准备就绪"));
  $<HTMLElement>('top-live-dot').classList.toggle('busy', pollFailures > 0);
  mappingCountLabel.textContent = uiText("{0} 个", { 0: mappings.length });
  stopAllBtn.disabled = mappings.length === 0;
  portcheckBtn.disabled = portcheckBtn.dataset.busy === '1';
  sniperProbeBtn.disabled = sniperProbeBtn.dataset.busy === '1';
}

function renderMappings(): void {
  const focusedRow = document.activeElement instanceof HTMLElement ? document.activeElement.closest('tr[data-id]') : null;
  const focusedId = focusedRow instanceof HTMLElement ? focusedRow.dataset.id : undefined;
  const frag = document.createDocumentFragment();
  for (const m of mappings) {
    const tr = makeEl('tr'); tr.dataset.id = String(m.id); tr.tabIndex = 0;
    const isSelected = selectedId === m.id; tr.classList.toggle('selected', isSelected); tr.setAttribute('aria-selected', String(isSelected));
    tr.title = uiText("{0} · {1} {2} → {3}:{4}", { 0: m.name, 1: m.protocol.toUpperCase(), 2: m.localPort || uiText("随机"), 3: m.backendHost, 4: m.backendPort });
    const tdSel = makeEl('td'); tdSel.append(makeEl('span', 'row-select')); tr.append(tdSel);

    const tdName = makeEl('td'); const nameStack = makeEl('div', 'name-stack');
    const name = makeEl('div', 'mapping-name', m.name); name.title = m.name; nameStack.append(name);
    const meta = makeEl('div', 'meta-badges');
    meta.append(makeEl('span', `proto-pill proto-${m.protocol}`, m.protocol.toUpperCase()));
    if (m.btGuard) meta.append(makeEl('span', 'feature-pill warn', uiText("BT 反吸血")));
    if (m.proxyProtocol) meta.append(makeEl('span', 'feature-pill', m.proxyV1 ? 'PROXY v1' : 'PROXY v2'));
    if (m.usePortSniper) meta.append(makeEl('span', 'feature-pill sniper', 'PortSniper'));
    else if (m.autoPort) meta.append(makeEl('span', 'feature-pill', uiText("自动端口")));
    nameStack.append(meta); tdName.append(nameStack); tr.append(tdName);

    const tdLocal = makeEl('td'); const localText = m.localPort > 0 ? String(m.localPort) : (m.usePortSniper ? uiText("狙击分配中") : uiText("随机中"));
    const localSpan = makeEl('div', 'cell-strong', localText);
    localSpan.title = m.usePortSniper ? uiText("本地端口由 PortSniper 命中结果自动分配") : m.autoPort ? uiText("本地端口：随机（可从 1024–65535 中选择）") : uiText("本地监听端口");
    tdLocal.append(localSpan);
    if (m.usePortSniper) tdLocal.append(makeEl('div', 'cell-sub', uiText("外部 {0}", { 0: m.sniperExternalPort })));
    tr.append(tdLocal);

    const tdService = makeEl('td'); const service = makeEl('div', 'cell-mono', `${m.backendHost}:${m.backendPort}`); service.title = `${m.backendHost}:${m.backendPort}`; tdService.append(service);
    const serviceSub = makeEl('div', 'cell-sub', `STUN ${m.stunHost}:${m.stunPort}`); serviceSub.title = `STUN ${m.stunHost}:${m.stunPort}`; tdService.append(serviceSub); tr.append(tdService);

    const tdPublic = makeEl('td');
    if (m.publicAddress) { const p = makeEl('div', 'public-addr', m.publicAddress); p.title = uiText("公网映射：{0}", { 0: m.publicAddress }); tdPublic.append(p); }
    else { const p = makeEl('div', 'empty-inline', isActiveMapping(m) ? (m.usePortSniper ? uiText("等待公网 {0}…", { 0: m.sniperExternalPort }) : uiText("等待映射…")) : '—'); tdPublic.append(p); }
    if (m.connectionCount > 0) tdPublic.append(makeEl('div', 'cell-sub', uiText("{0} 条活跃连接", { 0: m.connectionCount })));
    tr.append(tdPublic);

    const tdStatus = makeEl('td'); const status = makeEl('span', `status-pill ${statusClass(m.statusKind)}`, m.status); status.title = m.sniperDetail || m.status; tdStatus.append(status);
    if (m.usePortSniper) tdStatus.append(makeEl('div', 'cell-sub', uiText("PortSniper · 尝试 {0} 次 · 第 {1} 轮", { 0: m.sniperAttempts, 1: m.sniperRounds })));
    if (m.notifyLastResult) tdStatus.append(makeEl('div', 'cell-sub', uiText("通知：{0}", { 0: m.notifyLastResult })));
    tr.append(tdStatus);

    const tdKeep = makeEl('td'); const keep = makeEl('span', 'cell-sub', agoText(m.lastKeepalive, nowMs)); if (m.lastKeepalive) keep.title = dateTimeText(m.lastKeepalive); else keep.title = uiText("尚未成功保活"); tdKeep.append(keep); tr.append(tdKeep);

    const tdTraffic = makeEl('td'); const traffic = makeEl('div', 'traffic-cell');
    traffic.append(makeEl('span', 'arrow-down', `↓ ${formatBytes(m.bytesIn)}`), document.createTextNode('  /  '), makeEl('span', 'arrow-up', `↑ ${formatBytes(m.bytesOut)}`));
    tdTraffic.append(traffic); tr.append(tdTraffic);
    frag.append(tr);
  }
  mappingRows.replaceChildren(frag);
  mappingEmpty.hidden = mappings.length > 0;
  mappingTable.hidden = mappings.length === 0;
  if (focusedId !== undefined) { const restored = mappingRows.querySelector<HTMLElement>(`tr[data-id="${focusedId}"]`); restored?.focus({ preventScroll: true }); }
  updateActionButtons();
}

function updateActionButtons(): void {
  const m = selectedMapping(); const active = !!m && isActiveMapping(m);
  startBtn.disabled = !m || active; stopBtn.disabled = !m || !active; deleteBtn.disabled = !m; connectionBtn.disabled = !m;
  btToggleBtn.classList.toggle('btn-bt-on', !!m?.btGuard);
  btToggleBtn.textContent = m?.btGuard ? uiText("BT反吸血：开") : uiText("BT反吸血：关");
  mappingNotifyBtn.disabled = !m;
  mappingNotifyBtn.title = m ? uiText("为映射「{0}」选择通知脚本（只选择，不编辑源码）", { 0: m.name }) : uiText("请先在列表中选择一个映射");
  btToggleBtn.title = !m ? uiText("请先在列表中选择一个映射") : m.protocol === 'udp' ? uiText("BT 反吸血只对 TCP 映射有效") : uiText("切换选中映射的 BT 反吸血开关");
  if (m && !isActiveMapping(m) && m.statusKind !== 'error') btToggleBtn.classList.remove('btn-bt-on');
}

function renderBlacklist(): void {
  const frag = document.createDocumentFragment();
  for (const rule of blacklist) {
    const tr = makeEl('tr'); tr.dataset.ruleId = String(rule.id);
    tr.append(makeEl('td', 'rule-code', rule.rule), makeEl('td', 'rule-code', rule.range));
    const tdHit = makeEl('td'); tdHit.append(makeEl('span', 'hit-pill', String(rule.hits))); tr.append(tdHit);
    const tdNote = makeEl('td', rule.note ? 'note-code note-auto' : 'note-code', rule.note || '—'); tr.append(tdNote);
    const tdAction = makeEl('td'); const button = makeEl('button', 'btn btn-tiny btn-danger-soft', uiText("删除")); button.type = 'button'; button.dataset.deleteRule = String(rule.id); tdAction.append(button); tr.append(tdAction);
    frag.append(tr);
  }
  blacklistRows.replaceChildren(frag); blacklistEmpty.hidden = blacklist.length > 0;
  const totalHits = blacklist.reduce((sum, r) => sum + r.hits, 0);
  blacklistSummary.textContent = uiText("{0} 条规则 · 累计命中 {1} 次", { 0: blacklist.length, 1: totalHits });
  blacklistCount.textContent = String(blacklist.length);
}

function renderConnections(connections: ConnectionView[]): void {
  const dialogOpen = connectionsDialog.open;
  const id = connectionOpenId; const m = id === null ? null : mappings.find((x) => x.id === id) ?? null;
  if (!dialogOpen || !m) return;
  connectionsTitle.textContent = uiText("连接表 · {0}", { 0: m.name });
  connectionsSubtitle.textContent = uiText("{0} · 本地 {1} → {2}:{3} · {4} 条活跃{5}", { 0: m.protocol.toUpperCase(), 1: m.localPort, 2: m.backendHost, 3: m.backendPort, 4: connections.length, 5: m.protocol === 'udp' ? uiText("（UDP 会话 300 秒无流量回收）") : '' });
  const frag = document.createDocumentFragment();
  for (const c of connections) {
    const tr = makeEl('tr'); tr.append(makeEl('td', 'rule-code', c.peer));
    const protoCell = makeEl('td'); protoCell.append(makeEl('span', `proto-pill proto-${c.protocol}`, c.protocol.toUpperCase())); tr.append(protoCell);
    tr.append(makeEl('td', 'cell-sub', clockText(c.startedAt)), makeEl('td', 'cell-sub', durationText(nowMs - c.startedAt)), makeEl('td', 'cell-sub', agoText(c.lastActive, nowMs)), makeEl('td', 'traffic-cell', `↓ ${formatBytes(c.bytesIn)} / ↑ ${formatBytes(c.bytesOut)}`));
    frag.append(tr);
  }
  connectionsRows.replaceChildren(frag); connectionsEmpty.hidden = connections.length > 0;
}

function applyI18n(lang: UiLang): void {
  document.documentElement.lang = lang;
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(key);
  });
  document.title = uiText('NAThelper {0} · NAT 穿透映射助手', { 0: APP_VERSION });
  document.querySelectorAll<HTMLElement>('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder;
    if (key) el.setAttribute('placeholder', t(key));
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-aria-label]').forEach((el) => {
    const key = el.dataset.i18nAriaLabel;
    if (key) el.setAttribute('aria-label', t(key));
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    const key = el.dataset.i18nTitle;
    if (key) el.setAttribute('title', t(key));
  });
  document.querySelectorAll<HTMLButtonElement>('.lang-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.lang === lang);
  });
  if (mappings.length || settings) { renderStats(); renderMappings(); renderBlacklist(); }
  if (logs.length) { logs = logs.map((entry) => ({ ...entry, text: uiText(canonicalText(entry.text)) })); renderAllLogs(); }
}

onUiLangChange((lang) => applyI18n(lang));
document.querySelectorAll<HTMLButtonElement>('.lang-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const lang = btn.dataset.lang === 'en' ? 'en' : 'zh-CN';
    if (getUiLang() === lang) return;
    try {
      const updated = await api.setUiLang(lang);
      settings = updated;
      setUiLang(updated.uiLang);
      applyI18n(updated.uiLang);
    } catch (error) {
      toast(uiText("切换失败（当前生效配置未改动）：{0}", { 0: error instanceof Error ? error.message : String(error) }), 'error');
    }
  });
});

function applyLive(live: LiveState): void {
  nowMs = live.now; mappings = live.mappings; blacklist = live.blacklist; if (live.settings) settings = live.settings;
  const liveLang = live.settings?.uiLang;
  const effectiveLang = live.uiLang ?? liveLang;
  if (effectiveLang && effectiveLang !== getUiLang()) { setUiLang(effectiveLang); applyI18n(effectiveLang); }
  if (selectedId !== null && !mappings.some((m) => m.id === selectedId)) { selectedId = null; }
  if (connectionOpenId !== null && !mappings.some((m) => m.id === connectionOpenId)) {
    connectionOpenId = null; if (connectionsDialog.open) connectionsDialog.close();
  }
  if (notifyDialogMappingId !== null && !mappings.some((m) => m.id === notifyDialogMappingId)) {
    notifyDialogMappingId = null; if (notifyDialog.open) notifyDialog.close();
  }
  addLiveLogs(live.logs);
  renderStats(); renderMappings(); renderHistory(); renderBlacklist(); renderConnections(live.connections);
}

async function pollNow(): Promise<void> {
  if (pollInFlight || Date.now() < pollBackoffUntil) return;
  pollInFlight = true;
  try {
    const live = await api.getLiveState(lastSeq, connectionOpenId);
    pollFailures = 0; pollBackoffUntil = 0; applyLive(live);
  } catch (error) {
    pollFailures++;
    const backoffMs = Math.min(10_000, 500 * 2 ** Math.min(pollFailures - 1, 5));
    pollBackoffUntil = Date.now() + backoffMs;
    renderStats();
    if (pollFailures === 1 || pollFailures % 20 === 0) toast(uiText("读取状态失败：{0}（{1} 秒后重试）", { 0: error instanceof Error ? error.message : String(error), 1: Math.round(backoffMs / 1000) }), 'error');
  } finally { pollInFlight = false; }
}

// ---------- UI preferences persistence (service address / STUN / script input) ----------
let pendingPatch: UiFieldPatch = {}; let patchInFlight = false;
function queueUiPatch(patch: UiFieldPatch): void {
  // 每次键入都排队写盘（主进程里是很小的 JSON，写盘为同步原子替换）；不靠页面卸载前的异步回调，
  // 因而即使用户刚改完地址就关闭应用，最后一个字符也已经持久化。
  Object.assign(pendingPatch, patch); void flushUiPatch();
}
async function flushUiPatch(): Promise<void> {
  if (patchInFlight) return; patchInFlight = true;
  try {
    while (Object.keys(pendingPatch).length > 0) {
      const patch = pendingPatch; pendingPatch = {}; settings = await api.updateUiFields(patch);
    }
  } catch (error) { toast(uiText("保存设置失败：{0}", { 0: error instanceof Error ? error.message : String(error) }), 'error'); }
  finally {
    patchInFlight = false;
    if (Object.keys(pendingPatch).length > 0) void flushUiPatch();
  }
}

stunInput.addEventListener('input', () => queueUiPatch({ lastStun: stunInput.value }));
backendHost.addEventListener('input', () => queueUiPatch({ lastBackendHost: backendHost.value }));
stunInput.addEventListener('blur', () => { void flushUiPatch(); });
backendHost.addEventListener('blur', () => { void flushUiPatch(); });
window.addEventListener('beforeunload', () => { void flushUiPatch(); });
usePortSniper.addEventListener('change', () => { updateSniperFields(); queueUiPatch({ lastUsePortSniper: usePortSniper.checked }); });
sniperExternalPort.addEventListener('input', () => queueUiPatch({ lastSniperExternalPort: sniperExternalPort.value.trim() }));
backendPort.addEventListener('input', updateSniperFields);

// ---------- protocol and form ----------
function setProtocol(proto: Protocol): void {
  selectedProtocol = proto;
  document.querySelectorAll<HTMLButtonElement>('.proto-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.proto === proto));
  updateOptionAvailability();
}
function updateOptionAvailability(): void {
  const tcp = selectedProtocol === 'tcp';
  btGuard.disabled = !tcp; proxyProtocol.disabled = !tcp; proxyV1.disabled = !tcp || !proxyProtocol.checked;
  $<HTMLElement>('bt-option').classList.toggle('inactive', !tcp);
  $<HTMLElement>('proxy-option').classList.toggle('inactive', !tcp);
  $<HTMLElement>('proxy-v1-option').classList.toggle('inactive', !tcp || !proxyProtocol.checked);
  updateSniperFields();
}
function updateSniperFields(): void {
  const on = usePortSniper.checked;
  sniperFields.hidden = !on;
  localPort.disabled = on;
  localPort.placeholder = on ? uiText("PortSniper 命中后自动分配") : uiText("留空 = 随机");
  const service = backendPort.value.trim();
  sniperServiceNote.textContent = service
    ? uiText("服务端口 = 本机服务实际监听的端口：{0}（沿用上方“服务端口”）", { 0: service })
    : uiText("服务端口 = 本机服务实际监听的端口（请填写上方“服务端口”）。");
}
document.querySelectorAll<HTMLButtonElement>('.proto-btn').forEach((btn) => btn.addEventListener('click', () => setProtocol(btn.dataset.proto === 'tcp' ? 'tcp' : 'udp')));
proxyProtocol.addEventListener('change', updateOptionAvailability);

function readFormInput(): AddMappingInput {
  return {
    protocol: selectedProtocol, localPort: localPort.value, backendHost: backendHost.value, backendPort: backendPort.value,
    name: mappingName.value, stun: stunInput.value, useUpnp: upnpToggle.checked, notifyScript: notifyDraftPath,
    btGuard: btGuard.checked, proxyProtocol: proxyProtocol.checked, proxyV1: proxyV1.checked,
    usePortSniper: usePortSniper.checked, sniperExternalPort: sniperExternalPort.value.trim(),
  };
}

mappingForm.addEventListener('submit', async (event) => {
  event.preventDefault(); if (!api) return; setFormFeedback('');
  addMappingBtn.disabled = true; const span = addMappingBtn.querySelector('span'); const oldLabel = span?.textContent ?? uiText("添加并启动"); if (span) span.textContent = uiText("正在添加…");
  try {
    const result = await api.addMapping(readFormInput());
    if (!result.ok) { setFormFeedback(result.error ?? uiText("添加映射失败，详见运行日志")); return; }
    selectedId = result.value ?? selectedId;
    localPort.value = ''; backendPort.value = ''; mappingName.value = '';
    setFormFeedback(uiText("已添加并启动映射，可在右侧列表查看状态。"), true);
    toast(uiText("映射已添加并自动启动")); await pollNow(); localPort.focus();
  } catch (error) { setFormFeedback(uiText("添加映射失败：{0}", { 0: error instanceof Error ? error.message : String(error) })); }
  finally { addMappingBtn.disabled = false; if (span) span.textContent = oldLabel; }
});

// ---------- notification script selection (no source editing in UI) ----------
function setNotifyDialogFeedback(message: string, ok = false): void {
  notifyDialogFeedback.textContent = message; notifyDialogFeedback.classList.toggle('ok', ok);
}

function renderNotifyDraft(): void {
  const choices = notifyDraftChoices;
  if (!choices) { notifyPickName.textContent = uiText("自动按端口查找"); notifyPickDesc.textContent = uiText("新映射将按服务端口 → 本地端口自动查找脚本。"); notifyPickPath.textContent = ''; return; }
  const selected = choices.options.find((o) => o.selected) ?? choices.options.find((o) => o.isAuto) ?? null;
  if (!selected) { notifyPickName.textContent = uiText("自动按端口查找"); notifyPickDesc.textContent = ''; notifyPickPath.textContent = ''; return; }
  notifyPickName.textContent = selected.isAuto ? uiText("自动按端口查找") : uiText("{0}{1}", { 0: selected.name, 1: selected.valid ? '' : uiText("（不可用）") });
  notifyPickDesc.textContent = selected.isAuto ? uiText("新映射将按服务端口 → 本地端口自动查找脚本（不指定固定文件）。") : (selected.error ?? selected.description);
  notifyPickPath.textContent = selected.isAuto ? uiText("自动按端口查找") : selected.path;
  notifyPickPath.title = selected.isAuto ? '' : selected.path;
  notifyPickName.title = choices.effectivePath ? uiText("当前生效：{0}", { 0: choices.effectivePath }) : '';
}

async function refreshNotifyDraftChoices(): Promise<void> {
  const token = ++notifyDraftToken;
  try {
    const result = await api.getNotifyScriptChoices(null);
    if (token !== notifyDraftToken || !result.ok || !result.value) return;
    notifyDraftChoices = result.value; notifyDraftPath = result.value.configuredPath; renderNotifyDraft();
  } catch { /* 选择列表读取失败保留上一次显示；主操作仍有明确反馈 */ }
}

function currentDialogChosen(): NotifyScriptOption | null {
  if (!notifyDialogChoices || notifyDialogChosen === null) return null;
  return notifyDialogChoices.options.find((o) => o.path === notifyDialogChosen) ?? null;
}

function renderNotifyDialog(): void {
  const choices = notifyDialogChoices; if (!choices) return;
  const isDefault = notifyDialogMappingId === null;
  notifyDialogTitle.textContent = isDefault ? uiText("选择通知脚本 · 新建映射默认") : uiText("选择通知脚本 · {0}", { 0: choices.mappingName });
  notifyDialogSub.textContent = isDefault
    ? uiText("从列表选择新建映射默认使用的通知脚本。只读展示脚本名称 / 说明 / 路径，不编辑源码；选择立即保存。")
    : uiText("为映射 #{0}「{1}」选择通知脚本；切换后立即生效，无需重启应用或映射，后续通知使用新脚本。", { 0: choices.mappingId, 1: choices.mappingName });

  const current = choices.options.find((o) => o.selected) ?? choices.options.find((o) => o.isAuto) ?? null;
  notifyDialogCurrent.replaceChildren();
  const currentTitle = makeEl('strong', '', uiText("当前选中：{0}", { 0: current ? (current.isAuto ? uiText("自动按端口查找") : current.name + (current.valid ? '' : uiText("（不可用）"))) : uiText("（未找到）") }));
  notifyDialogCurrent.append(currentTitle);
  if (current) {
    notifyDialogCurrent.append(makeEl('div', 'notify-current-desc', current.error ?? current.description));
    notifyDialogCurrent.append(makeEl('code', 'notify-current-path', current.isAuto ? uiText("自动按端口查找（按服务端口 → 本地端口查找）") : current.path));
  }
  if (choices.effectivePath && (!current || !current.isAuto && choices.effectivePath !== current.path)) {
    notifyDialogCurrent.append(makeEl('div', 'notify-current-desc', uiText("当前实际生效（{0}）：{1}{2}", { 0: choices.source === 'auto' ? uiText("按端口自动匹配") : uiText("已配置"), 1: choices.effectivePath, 2: choices.effectiveExists ? '' : uiText("（文件不存在）") })));
  }

  notifyDialogList.replaceChildren();
  for (const option of choices.options) {
    const label = makeEl('label', 'notify-option');
    if (option.path === notifyDialogChosen) label.classList.add('chosen');
    if (!option.valid) label.classList.add('invalid');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'notify-option'; radio.value = option.path;
    radio.checked = option.path === notifyDialogChosen; radio.disabled = notifyDialogBusy || (!option.valid && !option.isAuto);
    radio.addEventListener('change', () => { if (!radio.checked) return; notifyDialogChosen = option.path; setNotifyDialogFeedback(''); renderNotifyDialog(); });
    const body = makeEl('span', 'notify-option-body');
    const top = makeEl('span', 'notify-option-top');
    top.append(makeEl('strong', 'notify-option-name', option.isAuto ? uiText("自动按端口查找") : option.name));
    if (option.selected) top.append(makeEl('span', 'notify-badge current', uiText("当前选中")));
    if (option.isAuto) top.append(makeEl('span', 'notify-badge', uiText("自动")));
    if (!option.valid) top.append(makeEl('span', 'notify-badge invalid', uiText("无效")));
    else if (option.current && !option.selected) top.append(makeEl('span', 'notify-badge ok', uiText("当前生效")));
    body.append(top);
    body.append(makeEl('span', 'notify-option-desc', option.error ?? option.description));
    body.append(makeEl('code', 'notify-option-path', option.isAuto ? uiText("不指定文件；按服务端口 → 本地端口自动查找") : option.path));
    label.append(radio, body);
    notifyDialogList.append(label);
  }
  const chosen = currentDialogChosen();
  notifyDialogApply.disabled = notifyDialogBusy || !chosen || !chosen.valid;
  notifyDialogTest.disabled = notifyDialogBusy || notifyDialogMappingId === null;
  if (!notifyDialogBusy) {
    if (!chosen) notifyDialogStatus.textContent = uiText("请选择一个通知脚本");
    else if (!chosen.valid) notifyDialogStatus.textContent = uiText("当前选择不可用：{0}", { 0: chosen.error ?? uiText("脚本无效") });
    else if (notifyDialogMappingId !== null && chosen.path === choices.configuredPath) notifyDialogStatus.textContent = uiText("当前已选中这个脚本；选择其它脚本后会立即切换。");
    else if (notifyDialogMappingId === null && chosen.path === choices.configuredPath) notifyDialogStatus.textContent = uiText("当前新建映射默认脚本");
    else notifyDialogStatus.textContent = uiText("已选择待应用的脚本，点“使用所选脚本”立即生效");
  }
}

async function loadNotifyDialogChoices(feedback = ''): Promise<void> {
  const target = notifyDialogMappingId; const token = ++notifyDialogToken;
  notifyDialogChoices = null; notifyDialogChosen = null; notifyDialogBusy = false;
  notifyDialogCurrent.textContent = uiText("正在读取通知脚本列表…");
  notifyDialogList.replaceChildren(); notifyDialogApply.disabled = true; notifyDialogTest.disabled = true;
  notifyDialogStatus.textContent = uiText("正在读取…"); setNotifyDialogFeedback(feedback);
  try {
    const result = await api.getNotifyScriptChoices(target);
    if (token !== notifyDialogToken || notifyDialogMappingId !== target || !notifyDialog.open) return;
    if (!result.ok || !result.value) {
      notifyDialogTitle.textContent = uiText("选择通知脚本");
      notifyDialogCurrent.textContent = uiText("读取通知脚本列表失败：{0}", { 0: result.error ?? uiText("未知错误") });
      notifyDialogStatus.textContent = uiText("读取失败");
      return;
    }
    notifyDialogChoices = result.value;
    notifyDialogChosen = result.value.options.some((o) => o.path === result.value!.configuredPath) ? result.value.configuredPath : (result.value.options.find((o) => o.isAuto)?.path ?? null);
    renderNotifyDialog();
  } catch (error) {
    if (token !== notifyDialogToken || notifyDialogMappingId !== target) return;
    notifyDialogCurrent.textContent = uiText("读取通知脚本列表失败：{0}", { 0: error instanceof Error ? error.message : String(error) });
    notifyDialogStatus.textContent = uiText("读取失败");
  }
}

function openNotifyChooser(mappingId: number | null): void {
  if (mappingId !== null && !mappings.some((m) => m.id === mappingId)) { toast(uiText("请先在列表中选择一个映射"), 'error'); return; }
  notifyDialogMappingId = mappingId; notifyDialogToken++; notifyDialogChoices = null; notifyDialogChosen = null; notifyDialogBusy = false;
  setNotifyDialogFeedback('');
  notifyDialogTitle.textContent = uiText("选择通知脚本"); notifyDialogSub.textContent = uiText("正在读取通知脚本列表…");
  if (!notifyDialog.open) notifyDialog.showModal();
  void loadNotifyDialogChoices();
}

async function applyNotifyDialog(): Promise<void> {
  const id = notifyDialogMappingId; const chosen = currentDialogChosen();
  if (!chosen) { setNotifyDialogFeedback(uiText("请先选择一个通知脚本")); return; }
  if (!chosen.valid) { setNotifyDialogFeedback(chosen.error ?? uiText("所选通知脚本不可用")); return; }
  if (notifyDialogBusy) return;
  notifyDialogBusy = true; notifyDialogApply.disabled = true; notifyDialogReload.disabled = true; notifyDialogTest.disabled = true;
  notifyDialogStatus.textContent = uiText("正在校验并应用…"); setNotifyDialogFeedback('');
  try {
    if (id === null) {
      settings = await api.updateUiFields({ lastNotifyScript: chosen.path });
      notifyDraftPath = chosen.path;
      await refreshNotifyDraftChoices();
      await loadNotifyDialogChoices(uiText("已保存为新建映射默认通知脚本；无需重启应用。"));
      setNotifyDialogFeedback(uiText("已保存。新建映射将使用该脚本，重启后仍保持。"), true);
      toast(uiText("已选择默认通知脚本"));
    } else {
      const result = await api.applyNotifyScript(id, chosen.path);
      if (notifyDialogMappingId !== id) return;
      if (!result.ok) {
        setNotifyDialogFeedback(result.error ?? uiText("切换通知脚本失败"));
        notifyDialogStatus.textContent = uiText("切换失败（当前生效配置未改动）");
        return;
      }
      await pollNow();
      await refreshNotifyDraftChoices();
      await loadNotifyDialogChoices();
      setNotifyDialogFeedback(uiText("已切换并立即生效；旧通知任务已作废，当前映射已按新脚本重跑通知。"), true);
      notifyDialogStatus.textContent = uiText("已切换并立即生效");
      toast(uiText("通知脚本已切换并立即生效"));
    }
  } catch (error) {
    setNotifyDialogFeedback(uiText("切换失败（当前生效配置未改动）：{0}", { 0: error instanceof Error ? error.message : String(error) }));
    notifyDialogStatus.textContent = uiText("切换失败（当前生效配置未改动）");
  } finally {
    notifyDialogBusy = false; notifyDialogReload.disabled = false;
    if (notifyDialogChoices) renderNotifyDialog(); else notifyDialogApply.disabled = true;
  }
}

notifyChooseBtn.addEventListener('click', () => openNotifyChooser(null));
mappingNotifyBtn.addEventListener('click', () => { const m = selectedMapping(); if (!m) { toast(uiText("请先在列表中选择一个映射"), 'error'); return; } openNotifyChooser(m.id); });
notifyDialogReload.addEventListener('click', () => { if (!notifyDialogBusy) void loadNotifyDialogChoices(); });
notifyDialogApply.addEventListener('click', () => { void applyNotifyDialog(); });
notifyDialogTest.addEventListener('click', () => {
  const id = notifyDialogMappingId; if (id === null || notifyDialogBusy) return;
  void (async () => {
    try {
      const result = await api.testNotifyScript(id);
      if (notifyDialogMappingId !== id) return;
      if (!result.ok) { setNotifyDialogFeedback(result.error ?? uiText("触发通知测试失败")); return; }
      setNotifyDialogFeedback(uiText("已触发一次通知测试（使用当前生效脚本），结果会显示在映射列表的通知状态中。"), true);
      await pollNow();
    } catch (error) { setNotifyDialogFeedback(uiText("触发通知测试失败：{0}", { 0: error instanceof Error ? error.message : String(error) })); }
  })();
});
notifyDialog.addEventListener('close', () => {
  notifyDialogMappingId = null; notifyDialogChoices = null; notifyDialogChosen = null; notifyDialogBusy = false; notifyDialogToken++;
});



// ---------- mapping table/actions ----------
function selectMapping(id: number): void { selectedId = id; renderMappings(); }
mappingRows.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('tr[data-id]') : null;
  if (target?.dataset.id) selectMapping(Number(target.dataset.id));
});
mappingRows.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('tr[data-id]') : null;
  if (target?.dataset.id) { event.preventDefault(); selectMapping(Number(target.dataset.id)); }
});
async function actWithSelection(action: (m: MappingView) => Promise<ActionResult>): Promise<void> {
  const m = selectedMapping(); if (!m) { toast(uiText("请先在列表中选择一个映射"), 'error'); return; }
  const result = await action(m); if (!result.ok && result.error) toast(result.error, 'error'); await pollNow();
}
startBtn.addEventListener('click', () => { void actWithSelection((m) => api.startMapping(m.id)).then(() => { if (selectedMapping()?.statusKind !== 'error') toast(uiText("已发出启动指令")); }); });
stopBtn.addEventListener('click', () => { void actWithSelection((m) => api.stopMapping(m.id)); });
deleteBtn.addEventListener('click', () => { void actWithSelection(async (m) => { const r = await api.deleteMapping(m.id); if (r.ok) { if (connectionOpenId === m.id) { connectionOpenId = null; if (connectionsDialog.open) connectionsDialog.close(); } selectedId = null; toast(uiText("已删除映射「{0}」", { 0: m.name })); } return r; }); });
stopAllBtn.addEventListener('click', async () => { const r = await api.stopAllMappings(); if (!r.ok) toast(r.error ?? uiText("停止全部失败"), 'error'); await pollNow(); });
btToggleBtn.addEventListener('click', () => { void actWithSelection(async (m) => { if (m.protocol !== 'tcp') { toast(uiText("BT 反吸血只对 TCP 映射有效"), 'error'); return { ok: false }; } return api.setBtGuard(m.id, !m.btGuard); }); });

connectionBtn.addEventListener('click', async () => {
  const m = selectedMapping(); if (!m) { toast(uiText("请先在列表中选择一个映射"), 'error'); return; }
  connectionOpenId = m.id; connectionsTitle.textContent = uiText("连接表 · {0}", { 0: m.name }); connectionsSubtitle.textContent = uiText("正在读取连接…"); connectionsRows.replaceChildren(); connectionsEmpty.hidden = false; connectionsEmpty.textContent = uiText("正在读取当前连接…");
  if (!connectionsDialog.open) connectionsDialog.showModal();
  await pollNow();
});
connectionsDialog.addEventListener('close', () => { connectionOpenId = null; connectionsEmpty.textContent = uiText("当前没有活跃连接。"); });

// ---------- dialogs / blacklist ----------
document.querySelectorAll<HTMLElement>('[data-close]').forEach((btn) => btn.addEventListener('click', () => { const d = document.getElementById(btn.dataset.close ?? ''); if (d instanceof HTMLDialogElement) d.close(); }));
for (const dialog of [connectionsDialog, blacklistDialog, notifyDialog, tutorialDialog]) {
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
}
blacklistBtn.addEventListener('click', () => { blacklistFeedback.textContent = ''; renderBlacklist(); if (!blacklistDialog.open) blacklistDialog.showModal(); });
blacklistForm.addEventListener('submit', async (event) => {
  event.preventDefault(); const rule = blacklistInput.value.trim();
  if (!rule) { blacklistFeedback.textContent = uiText("请先输入规则"); return; }
  const r = await api.addBlacklistRule(rule);
  if (!r.ok) { blacklistFeedback.textContent = uiText("添加失败：{0}", { 0: r.error ?? uiText("未知错误") }); return; }
  blacklistInput.value = ''; blacklistFeedback.textContent = uiText("已添加，立即生效。"); await pollNow();
});
blacklistRows.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const btn = event.target.closest<HTMLButtonElement>('[data-delete-rule]'); if (!btn) return;
  void (async () => { const r = await api.deleteBlacklistRule(Number(btn.dataset.deleteRule)); if (!r.ok) blacklistFeedback.textContent = r.error ?? uiText("删除失败"); await pollNow(); })();
});
$<HTMLButtonElement>('blacklist-clear-btn').addEventListener('click', async () => {
  if (blacklist.length === 0) { blacklistFeedback.textContent = uiText("当前没有规则可清空"); return; }
  const r = await api.clearBlacklist(); if (!r.ok) blacklistFeedback.textContent = r.error ?? uiText("清空失败"); else blacklistFeedback.textContent = uiText("已清空全部黑名单规则。"); await pollNow();
});

// ---------- log and port check ----------
clearLogBtn.addEventListener('click', async () => { const r = await api.clearLogs(); if (!r.ok) { toast(r.error ?? uiText("清空日志失败"), 'error'); return; } logs = []; renderAllLogs(); await pollNow(); });
portcheckBtn.addEventListener('click', async () => {
  if (portcheckBtn.dataset.busy === '1') return;
  portcheckBtn.dataset.busy = '1'; portcheckBtn.disabled = true; portcheckResult.textContent = uiText("检查中…"); portcheckResult.className = 'portcheck-result busy'; portcheckResult.title = '';
  try {
    await flushUiPatch(); // STUN 输入框最新的值要先落盘，随后检查读取的就是这个值
    const r = await api.checkExternalPort(portcheckPort.value.trim(), portcheckProto.value === 'tcp' ? 'tcp' : 'udp');
    if (r.ok && r.value) {
      const v: PortCheckResult = r.value; const label = uiText("{0} 外部端口 {1}{2}", { 0: v.protocol.toUpperCase(), 1: v.extPort ?? '—', 2: v.fromMapping ? uiText("（映射记录）") : '' });
      portcheckResult.textContent = label; portcheckResult.className = 'portcheck-result ok'; portcheckResult.title = v.extIp ? uiText("公网 {0}:{1}", { 0: v.extIp, 1: v.extPort }) : label;
    } else { portcheckResult.textContent = uiText("失败（见日志）"); portcheckResult.className = 'portcheck-result fail'; portcheckResult.title = r.error ?? ''; }
    await pollNow();
  } catch (error) { portcheckResult.textContent = uiText("失败（见日志）"); portcheckResult.className = 'portcheck-result fail'; portcheckResult.title = error instanceof Error ? error.message : String(error); }
  finally { portcheckBtn.dataset.busy = '0'; portcheckBtn.disabled = false; }
});
sniperProbeBtn.addEventListener('click', async () => {
  if (sniperProbeBtn.dataset.busy === '1') return;
  sniperProbeBtn.dataset.busy = '1'; sniperProbeBtn.disabled = true;
  sniperProbeResult.textContent = uiText("正在探测当前分配窗口…"); sniperProbeResult.className = 'portcheck-result busy'; sniperProbeResult.title = '';
  try {
    await flushUiPatch();
    const protocol: Protocol = sniperProbeProto.value === 'tcp' ? 'tcp' : 'udp';
    const result = await api.probePortSniperWindow(protocol);
    if (result.ok && result.value) {
      const v = result.value;
      sniperProbeResult.textContent = uiText("{0} 窗口 {1}–{2} · 当前块 {3}–{4} · 公网 {5}:{6} · 本地 {7}", { 0: v.protocol.toUpperCase(), 1: v.windowStart, 2: v.windowEnd, 3: v.blockStart, 4: v.blockEnd, 5: v.publicIp, 6: v.extPort, 7: v.localPort });
      sniperProbeResult.className = 'portcheck-result ok';
      sniperProbeResult.title = `RTT ${v.rttMs} ms · STUN ${v.stunHost}:${v.stunPort}`;
    } else {
      sniperProbeResult.textContent = uiText("失败（见日志）"); sniperProbeResult.className = 'portcheck-result fail'; sniperProbeResult.title = result.error ?? '';
    }
    await pollNow();
  } catch (error) {
    sniperProbeResult.textContent = uiText("失败（见日志）"); sniperProbeResult.className = 'portcheck-result fail';
    sniperProbeResult.title = error instanceof Error ? error.message : String(error);
  } finally { sniperProbeBtn.dataset.busy = '0'; sniperProbeBtn.disabled = false; }
});

async function bootstrap(): Promise<void> {
  const b: Bootstrap = await api.getBootstrap();
  settings = b.settings; mappings = b.mappings; blacklist = b.blacklist; logs = b.logs; nowMs = Date.now();
  lastSeq = logs.reduce((max, e) => Math.max(max, e.seq), 0);
  $<HTMLElement>('app-version').textContent = b.appVersion || APP_VERSION;
  const initialLang = b.uiLang ?? b.settings?.uiLang;
  if (initialLang) { setUiLang(initialLang); applyI18n(initialLang); }
  // 每次启动都显示内置教程；关闭仅作用于本次会话，不写入任何持久化开关。
  if (!tutorialDialog.open) tutorialDialog.showModal();
  stunInput.value = settings.lastStun || DEFAULT_STUN_TEXT;
  backendHost.value = settings.lastBackendHost || DEFAULT_BACKEND_HOST;
  usePortSniper.checked = settings.lastUsePortSniper === true;
  sniperExternalPort.value = settings.lastSniperExternalPort || '';
  notifyDraftPath = settings.lastNotifyScript || '';
  document.title = uiText("NAThelper {0} · NAT 穿透映射助手", { 0: b.appVersion || APP_VERSION });
  lastNameHistorySignature = '';
  renderAllLogs(); renderStats(); renderMappings(); renderHistory(); renderBlacklist();
  setProtocol('udp');
  updateSniperFields();
  void refreshNotifyDraftChoices();
  window.setInterval(() => { void pollNow(); }, 500);
}

bootstrap().catch((error) => {
  const box = $<HTMLDivElement>('boot-error'); box.hidden = false; box.textContent = uiText("NAThelper 启动失败：{0}", { 0: error instanceof Error ? error.message : String(error) });
  toast(uiText("界面初始化失败，请查看启动错误信息"), 'error');
});
