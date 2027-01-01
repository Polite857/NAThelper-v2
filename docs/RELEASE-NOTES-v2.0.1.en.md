# NAThelper v2.0.1 Release Notes (English)

- Version: 2.0.1 (tag `v2.0.1`)
- License: GNU General Public License v3 (GPL-3.0-only)
- Repository: https://github.com/Polite857/NAThelper-v2
- Downloads: https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.1

## What's new

## Fixes in v2.0.1

1. **STUN port fallback corrected**: omitting the port now uses the STUN protocol default **3478**; explicit ports are still honored. The default STUN server is now the domain name **sip.newageos.top:60887** instead of a fixed IP address.
2. **Startup tutorial on every launch**: an eMule / BT configuration guide (bilingual, scrollable, with an explicit Close button) appears on every startup. Closing it only dismisses the current session; there is no "do not show again" setting.
3. **A-record-only STUN hostname resolution**: DNS A queries only (`dns.resolve4`); IPv6 literals are rejected and AAAA results are never used, with clear errors when no A record exists or resolution fails.
4. **immortalWrt / OpenWrt (miniupnpd) UPnP detection fixed**: IGD serviceType matching now tolerates namespace, version and casing variations, and multiple SSDP LOCATION candidates are inspected to select the real gateway, fixing the false "no WANIPConnection / WANPPPConnection service in gateway description" error.

1. **Portable single-file executables**: all four EXEs are .NET 8 self-contained single-file WinForms shells with a compressed application payload trailer (`NATHPAK1`). Double-click to run: no installer, no administrator privileges, no writes to system directories. Resources are extracted to `%TEMP%\NAThelper-v2.0.1-<pid>-<random>` and cleaned up automatically on exit (including retry to wait for child-process unlock and cleanup of stale 3-day-old extraction directories).
2. **Simplified Chinese / English switch**: top-bar buttons and the tray "Interface Language" submenu switch immediately; UI text, prompts, errors, tray menu and logs are re-translated together and persisted in `settings.json` (`uiLang`). First launch follows the system locale; `NATHELPER_LANG`, `--lang` and `%APPDATA%\NAThelper\ui-lang.txt` overrides are supported.
3. **Four variants**: x64/x86 bundle the matching Node.js 24.24.0 runtime; NoNode-x64/NoNode-x86 use local Node.js >= 20.12 with explicit bilingual missing/outdated messages. All variants embed the .NET 8 Desktop Runtime and require the system WebView2 Runtime.
4. **Existing features preserved**: STUN/UPnP, TCP+UDP same-port isolation, HTTP keepalive, PROXY protocol v1/v2, IPv4 blacklist, BT leech guard, PortSniper (including UPnP router mapping after TCP hits and unlimited TCP connections), read-only notification script picker, tray lifecycle and localhost-only random-token HTTP API.
5. **GPLv3 license**: full GPLv3 `LICENSE`, SPDX headers on source files, and `GPL-3.0-only` in both `package.json` and `package-lock.json` root packages.

## Checksums (authoritative final values)

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `NAThelper-x64.exe` | 102,666,402 | `b7c7b577da58ec96e5dd6f2a16d3f9e97c28557611b72fe590999ffe36eca426` |
| `NAThelper-x86.exe` | 97,739,796 | `b67b1252d83b7dc42f7fe035d2900764c24755ac26f9343eb104a85a40c68a02` |
| `NAThelper-NoNode-x64.exe` | 66,468,822 | `05ec13ab8e5b0317ba894d44cf38f3f9761acc401a192d98cb22b0a947e82055` |
| `NAThelper-NoNode-x86.exe` | 60,949,412 | `a46507e39fb75ed3844b2ca68d6673a2f4b231fa20203140b2fc3d899aecac54` |

## Verification

- `npm run typecheck` passed (3 tsconfigs); `npm test` 15 files / 89 tests passed; `npm run test:e2e` 7 tests passed (system Edge).
- Real-window smoke tests on all four EXEs: Chinese/English switching and persistence across restart, `--lang=en` override, embedded/system Node paths, extraction and exit cleanup, basic UDP mapping, graceful exit.
- Tray lifecycle 3 rounds ALL-PASS: minimize releases WebView2, background UDP forwarding continues, restore creates no duplicate WebView, no leftovers on exit.
- Not verified: x86 variant on a physical 32-bit Windows machine (verified on 64-bit Windows 11 under WOW64); no Authenticode signature; no third-party external-node inbound reachability test (depends on Windows Firewall, router and ISP).

## Upgrade & compatibility notes

- This v2.0.1 release lives in the new repository `Polite857/NAThelper-v2`, completely separate from the legacy C/Win32 `Polite857/NAThelper` (v1.2.1). Do not mix releases or tags between the two repositories.
- Active mappings live in memory and stop on exit; v2 does not automatically migrate live mappings from the legacy process, but read-only imports the legacy `NAThelper-notify.ini` notification mappings.
- Minimum OS: Windows 10 1809+ with the system Microsoft Edge WebView2 Runtime; XP/Vista/7 are not supported.

For more details see [README.en.md](../README.en.md) and [README-EN.txt](../README-EN.txt).