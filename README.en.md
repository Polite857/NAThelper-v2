# NAThelper v2.0.1

NAThelper is a Windows **NAT traversal mapping assistant (IPv4)** with STUN/UPnP hole punching, TCP+UDP same-port isolation, PortSniper targeted hole punching, IPv4 blacklist, BT leech guard, PROXY protocol, notification scripts and tray residency.

> **What's new in v2.0.1**: portable single-file executables (double-click one EXE, no installer), instant Simplified Chinese / English UI switching, four x64/x86 and embedded/system Node.js variants, and GPLv3 licensing.
> Downloads and checksums: [GitHub Release v2.0.1](https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.1).

## Fixes in v2.0.1

1. **STUN port fallback corrected**: omitting the port now uses the STUN protocol default **3478**; explicit ports are still honored. The default STUN server is now the domain name **sip.newageos.top:60887** instead of a fixed IP address.
2. **Startup tutorial on every launch**: an eMule / BT configuration guide (bilingual, scrollable, with an explicit Close button) appears on every startup. Closing it only dismisses the current session; there is no "do not show again" setting.
3. **A-record-only STUN hostname resolution**: DNS A queries only (`dns.resolve4`); IPv6 literals are rejected and AAAA results are never used, with clear errors when no A record exists or resolution fails.
4. **immortalWrt / OpenWrt (miniupnpd) UPnP detection fixed**: IGD serviceType matching now tolerates namespace, version and casing variations, and multiple SSDP LOCATION candidates are inspected to select the real gateway, fixing the false "no WANIPConnection / WANPPPConnection service in gateway description" error.

## Four release artifacts (pick one)

| Artifact | Bytes | SHA-256 | OS / runtime requirements |
|---|---:|---|---|
| `NAThelper-x64.exe` | 102,666,402 | `b7c7b577da58ec96e5dd6f2a16d3f9e97c28557611b72fe590999ffe36eca426` | Windows 10 1809+ x64; Node.js 24.24.0 + .NET 8 embedded; system WebView2 Runtime required |
| `NAThelper-x86.exe` | 97,739,796 | `b67b1252d83b7dc42f7fe035d2900764c24755ac26f9343eb104a85a40c68a02` | Windows 10 1809+ x86 or x64 (WOW64); Node.js 24.24.0 win-x86 + .NET 8 embedded; system WebView2 Runtime required |
| `NAThelper-NoNode-x64.exe` | 66,468,822 | `05ec13ab8e5b0317ba894d44cf38f3f9761acc401a192d98cb22b0a947e82055` | Windows 10 1809+ x64; local Node.js >= 20.12 + system WebView2 Runtime; .NET 8 embedded |
| `NAThelper-NoNode-x86.exe` | 60,949,412 | `a46507e39fb75ed3844b2ca68d6673a2f4b231fa20203140b2fc3d899aecac54` | Windows 10 1809+ x86 or x64 (WOW64); local Node.js >= 20.12 + system WebView2 Runtime; .NET 8 embedded |

**Which one to choose:**

- Match your OS architecture: `NAThelper-x64.exe` for 64-bit Windows, `NAThelper-x86.exe` for 32-bit Windows (also runs under WOW64 on 64-bit Windows). Both bundle Node.js 24.24.0 and the .NET 8 Desktop Runtime, so neither Node.js nor .NET needs to be preinstalled.
- If you already have Node.js >= 20.12 installed and prefer smaller executables, use `NAThelper-NoNode-x64.exe` / `NAThelper-NoNode-x86.exe`. Missing or outdated Node.js produces an explicit bilingual error message.
- Every variant requires the system **Microsoft Edge WebView2 Runtime** (no bundled Chromium/Electron; runs as a standalone WinForms desktop window, not an Edge browser tab).
- Minimum OS: Windows 10 1809+ (including Windows 11); XP/Vista/7 are not supported (WebView2 Runtime unavailable).
- Runs as a normal user: no installer, no driver, no writes to system directories, no setup wizard. Application resources are extracted to `%TEMP%\NAThelper-v2.0.1-<pid>-<random>` and removed automatically on exit.

## Simplified Chinese / English switch

- On first launch, the system locale picks the language: Chinese -> Simplified Chinese, otherwise -> English.
- The `简体中文 / English` buttons in the top bar and the tray "Interface Language" submenu switch immediately; UI text, prompts, errors, tray menu and logs update together. The choice is persisted in `%APPDATA%\NAThelper\settings.json` (`uiLang`) and kept across restarts.
- Automation overrides: `NATHELPER_LANG=zh-CN|en`, `--lang=zh-CN|en`, and the `%APPDATA%\NAThelper\ui-lang.txt` signal file (`NATHELPER_USER_DATA` overrides the user data directory).

## Features

- **STUN (RFC5389)**: default `sip.newageos.top:60887`, UDP/TCP probe with a specified local port, external port check, XOR-MAPPED-ADDRESS.
- **UPnP**: SSDP discovery -> SOAP AddPortMapping -> read-back verification -> DeletePortMapping, 3600s lease with 25-minute renewal; supports WANIPConnection and WANPPPConnection.
- **TCP + UDP same-port isolation**: routing key is `protocol:port`, so TCP and UDP mappings can share the same numeric port without cross-traffic; no artificial cap on TCP connections.
- **Forwarding & keepalive**: UDP source session forwarding with idle expiry; TCP per-connection bidirectional relay with half-close and HTTP keepalive (30s HEAD, backoff reconnect, RST to avoid TIME_WAIT).
- **PROXY protocol**: TCP v2 / v1 source-address passthrough prepended to the outgoing stream.
- **IPv4 blacklist**: single IP / wildcard / prefix / CIDR / range; TCP new connections RST, UDP new sessions dropped, per-mapping scope.
- **BT leech guard**: per-mapping TCP toggle; >=2 concurrent connections from the same IP automatically ban /32.
- **PortSniper**: probes the 4096-window / 64-block model, concurrent STUN hole punching, UDP same-socket / TCP same-port listener + HTTP keeper handoff, automatic re-sniping on keepalive loss; when UPnP is enabled, TCP hits also add a router mapping for the locked local port (required for double NAT).
- **Notification scripts**: read-only candidate picker (extension/syntax/non-empty validation), automatic port-based lookup, failure backoff retry, 10-minute periodic recheck; relative paths resolve against `NATHELPER_BASE_DIR`.
- **Tray & window**: minimize-to-tray with WebView2 release while background forwarding continues; tray "Interface Language" submenu; localhost-only HTTP API with a random port and a 48-character random token.

## System requirements & dependencies

| Item | Requirement |
|---|---|
| OS | Windows 10 1809+ (x64 or x86 / WOW64), including Windows 11 |
| Browser engine | System Microsoft Edge WebView2 Runtime (the only external runtime prerequisite) |
| Node.js | `x64` / `x86` bundle 24.24.0; `NoNode-*` require local >= 20.12.0 |
| .NET | .NET 8 Desktop Runtime embedded in all variants |
| Privileges | Standard user; Windows Firewall / router / ISP port access configured by the user |

## Quick start

1. Download the appropriate EXE from [Release v2.0.1](https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.1) or the [60008 download portal](https://sip.newageos.top:60008/soft.html) and double-click it (no extraction or installation needed).
2. In Network settings, confirm the STUN server and UPnP switch; use "Probe Window" to inspect the public egress and current port block.
3. Add a mapping: choose UDP/TCP, local port (blank = auto), service address/port, name, notification script, BT leech guard and PROXY protocol; check "Use PortSniper module" for targeted hole punching.
4. Start/stop/delete mappings, inspect connections and blacklist; minimize to tray to release WebView2 while forwarding continues; closing the window stops all mappings, removes UPnP rules and cleans up the temp directory.
5. Switch between Simplified Chinese and English at any time from the top bar or tray menu.

See [English usage guide](README-EN.txt), [English release notes](docs/RELEASE-NOTES-v2.0.1.en.md), [使用说明](使用说明.txt) and [简体中文发布说明](docs/RELEASE-NOTES-v2.0.1.zh-CN.md) for details.

### Data & settings locations

- Settings: `%APPDATA%\NAThelper\settings.json` (overridable with `NATHELPER_USER_DATA`), written atomically; stores UI language, name history, notification script choice and form fields.
- Legacy notification mappings: `NAThelper-notify.ini` (UTF-16LE) read-only import; legacy notification log continues in UTF-16LE.
- WebView2 window cache: `%LOCALAPPDATA%\NAThelper\WebView2`.
- Active mappings: memory only, stopped on exit with UPnP rules removed; mappings are not restored on restart.

## Build & test

```powershell
npm install --no-audit --no-fund
npm run typecheck      # 3 strict tsconfigs
npm test               # 15 files / 89 tests
npm run test:e2e       # 7 tests (system Edge)
npm run build:v2       # dist-v2/ four EXEs, build-info.json, SHA256SUMS.txt
node scripts\smoke-v2.mjs   # real-window smoke for all four EXEs
```

Build prerequisites: Node.js 26+, .NET SDK 8.0.302+, and local Node Legacy v24.24.0 x64/x86 runtime templates (configurable via `NATHELPER_NODE_TEMPLATE_X64` / `NATHELPER_NODE_TEMPLATE_X86`; see `scripts/build-v2.mjs`). The four release EXEs are distributed only as Release attachments and are not committed to the source tree.

## Known limitations

- Active mappings are not persisted across restarts (by design); settings, name history, notification script choice and UI language are persisted.
- IPv4 only; UPnP supports WANIPConnection / WANPPPConnection only; double NAT requires UPnP.
- The x86 variant has not been run on a real 32-bit Windows physical machine; it was verified on 64-bit Windows 11 (WOW64) with real windows and PE header `0x14c`.
- Unsigned binaries: Windows SmartScreen may warn on first run; verify against the SHA-256 table above.
- The EXEs carry an appended resource payload; third-party PE rewriting or re-signing may break the trailer. Use the official published hashes.
- External reachability also depends on Windows Firewall, router and ISP configuration; when the TCP HTTP keeper target is unreachable there is no automatic fallback to STUN keepalive, and the displayed public endpoint may lag behind NAT reallocation.
- PortSniper TCP does not perform periodic same-port STUN verification after locking (Windows/Node limitation on multiple outbound TCP sockets on one port); it uses HTTP keeper plus re-sniping on consecutive failures and targets the tested 4096/64 CGNAT model.

## Checksums

Byte sizes and SHA-256 values of the four release EXEs are listed in the "Four release artifacts" table above. SHA-256 values of all source files are listed in [SHA256SUMS.txt](SHA256SUMS.txt) (`sha256sum -c SHA256SUMS.txt`).

## License

GNU General Public License v3 ([GPL-3.0-only](LICENSE)). This program is free software: you can use, modify and redistribute it under the terms of GPLv3. Third-party devDependencies keep their own licenses as declared in `package-lock.json`.