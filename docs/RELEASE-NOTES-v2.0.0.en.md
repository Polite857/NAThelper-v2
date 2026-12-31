# NAThelper v2.0.0 Release Notes (English)

- Version: 2.0.0 (tag `v2.0.0`)
- License: GNU General Public License v3 (GPL-3.0-only)
- Repository: https://github.com/Polite857/NAThelper-v2
- Downloads: https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.0 · https://sip.newageos.top:60008/soft.html

## What's new

1. **Portable single-file executables**: all four EXEs are .NET 8 self-contained single-file WinForms shells with a compressed application payload trailer (`NATHPAK1`). Double-click to run: no installer, no administrator privileges, no writes to system directories. Resources are extracted to `%TEMP%\NAThelper-v2.0.0-<pid>-<random>` and cleaned up automatically on exit (including retry to wait for child-process unlock and cleanup of stale 3-day-old extraction directories).
2. **Simplified Chinese / English switch**: top-bar buttons and the tray "Interface Language" submenu switch immediately; UI text, prompts, errors, tray menu and logs are re-translated together and persisted in `settings.json` (`uiLang`). First launch follows the system locale; `NATHELPER_LANG`, `--lang` and `%APPDATA%\NAThelper\ui-lang.txt` overrides are supported.
3. **Four variants**: x64/x86 bundle the matching Node.js 24.24.0 runtime; NoNode-x64/NoNode-x86 use local Node.js >= 20.12 with explicit bilingual missing/outdated messages. All variants embed the .NET 8 Desktop Runtime and require the system WebView2 Runtime.
4. **Existing features preserved**: STUN/UPnP, TCP+UDP same-port isolation, HTTP keepalive, PROXY protocol v1/v2, IPv4 blacklist, BT leech guard, PortSniper (including UPnP router mapping after TCP hits and unlimited TCP connections), read-only notification script picker, tray lifecycle and localhost-only random-token HTTP API.
5. **GPLv3 license**: full GPLv3 `LICENSE`, SPDX headers on source files, and `GPL-3.0-only` in both `package.json` and `package-lock.json` root packages.

## Checksums (authoritative final values)

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `NAThelper-x64.exe` | 102,666,264 | `dd78b6e4fa771925fde62e152cbfdd84c46f7cf30c58ca4265d72f2a9b22dd12` |
| `NAThelper-x86.exe` | 97,740,629 | `49cbb140421194825427ddd4bb9a907cb07c7dfe00bd546ef020732a8e6813cb` |
| `NAThelper-NoNode-x64.exe` | 66,464,139 | `d67f963e71bd825a4ea33100a7ca0c78116a83e9673a849c9a32d4fd29c424f5` |
| `NAThelper-NoNode-x86.exe` | 60,944,729 | `18368ec9fb5d6f65d9f2c18d37ed98c32ac200c8a630d3e0756ba78fa264d661` |

## Verification

- `npm run typecheck` passed (3 tsconfigs); `npm test` 15 files / 86 tests passed; `npm run test:e2e` 7 tests passed (system Edge).
- Real-window smoke tests on all four EXEs: Chinese/English switching and persistence across restart, `--lang=en` override, embedded/system Node paths, extraction and exit cleanup, basic UDP mapping, graceful exit.
- Tray lifecycle 3 rounds ALL-PASS: minimize releases WebView2, background UDP forwarding continues, restore creates no duplicate WebView, no leftovers on exit.
- Not verified: x86 variant on a physical 32-bit Windows machine (verified on 64-bit Windows 11 under WOW64); no Authenticode signature; no third-party external-node inbound reachability test (depends on Windows Firewall, router and ISP).

## Upgrade & compatibility notes

- This v2.0.0 release lives in the new repository `Polite857/NAThelper-v2`, completely separate from the legacy C/Win32 `Polite857/NAThelper` (v1.2.1). Do not mix releases or tags between the two repositories.
- Active mappings live in memory and stop on exit; v2 does not automatically migrate live mappings from the legacy process, but read-only imports the legacy `NAThelper-notify.ini` notification mappings.
- Minimum OS: Windows 10 1809+ with the system Microsoft Edge WebView2 Runtime; XP/Vista/7 are not supported.

For more details see [README.en.md](../README.en.md) and [README-EN.txt](../README-EN.txt).
