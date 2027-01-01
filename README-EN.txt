NAThelper v2.0.1 Usage Guide (English)
=====================================

1. Run (portable single file, no installation)
   Double-click one of the four EXEs; no extraction, installer or administrator rights needed:
   - NAThelper-x64.exe           : 64-bit Windows, Node.js 24.24.0 + .NET 8 embedded
   - NAThelper-x86.exe           : 32-bit Windows / 64-bit WOW64, Node.js 24.24.0 + .NET 8 embedded
   - NAThelper-NoNode-x64.exe    : 64-bit Windows, requires local Node.js >= 20.12
   - NAThelper-NoNode-x86.exe    : 32-bit Windows / 64-bit WOW64, requires local Node.js >= 20.12
   All variants require the system Microsoft Edge WebView2 Runtime; minimum Windows 10 1809+.
   A standalone desktop window opens (not an Edge browser tab). Resources are extracted to the
   user temp directory and cleaned up on exit; no system directories or drivers are touched.

2. Interface language
   - First launch follows the system locale (Simplified Chinese or English).
   - Use the top-bar '简体中文 / English' button or the tray 'Interface Language' submenu to
     switch instantly; the choice persists across restarts.
   - Automation overrides: NATHELPER_LANG=zh-CN|en or --lang=zh-CN|en.

3. Common operations
0. Startup guide: every launch shows the "Configuration Guide for eMule / BT Applications" with configuration steps, carrier NAT UDP mapping timeout notes and PortSniper allocation window guidance. Clicking Close only dismisses this session; it appears again on the next launch.
   - Default STUN is sip.newageos.top:60887; omitting the port uses 3478; hostnames resolve via A records only.
   - Network settings: confirm STUN server (default sip.newageos.top:60887) and UPnP switch;
     'Probe Window' shows the public egress and current port block.
   - Add mapping: UDP/TCP, local port (blank = random), service address/port, name, notification
     script, BT leech guard, PROXY protocol; check 'Use PortSniper module' for targeted hole
     punching (enable UPnP as well for double NAT).
   - Mapping list: start / stop / delete / stop all, connection table, blacklist, status and traffic.
   - Minimizing to tray releases WebView2 while background forwarding continues; closing the
     window stops all mappings, removes UPnP rules and cleans up the temp directory.

4. Data & notification scripts
   - Settings: %APPDATA%\NAThelper\settings.json (override with NATHELPER_USER_DATA).
   - Legacy NAThelper-notify.ini is read-only imported; notification scripts are selected from a
     read-only candidate list and receive the real public port (>=1024) as their sole argument.
   - Blank script = auto lookup by <service port>.<ext> then <local port>.<ext>
     (.py / .cmd / .bat / .exe).
   - Active mappings live in memory only and stop when the app exits.

5. Known limitations
   - IPv4 only; UPnP supports WANIPConnection / WANPPPConnection only.
   - External reachability also depends on Windows Firewall, router and ISP configuration.
   - Unsigned binaries: SmartScreen may warn on first run; verify the SHA-256 checksums.
   - XP/Vista/7 unsupported; x86 variant not tested on a physical 32-bit Windows machine.

6. Checksums (SHA-256)
NAThelper-x64.exe          102666402  b7c7b577da58ec96e5dd6f2a16d3f9e97c28557611b72fe590999ffe36eca426
NAThelper-x86.exe           97739796  b67b1252d83b7dc42f7fe035d2900764c24755ac26f9343eb104a85a40c68a02
NAThelper-NoNode-x64.exe    66468822  05ec13ab8e5b0317ba894d44cf38f3f9761acc401a192d98cb22b0a947e82055
NAThelper-NoNode-x86.exe    60949412  a46507e39fb75ed3844b2ca68d6673a2f4b231fa20203140b2fc3d899aecac54

7. License
GNU General Public License v3 (GPL-3.0-only); see LICENSE.