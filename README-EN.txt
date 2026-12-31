NAThelper v2.0.0 Usage Guide (English)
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
   - Network settings: confirm STUN server (default 106.55.38.133:60887) and UPnP switch;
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
NAThelper-x64.exe          102666264  dd78b6e4fa771925fde62e152cbfdd84c46f7cf30c58ca4265d72f2a9b22dd12
NAThelper-x86.exe           97740629  49cbb140421194825427ddd4bb9a907cb07c7dfe00bd546ef020732a8e6813cb
NAThelper-NoNode-x64.exe    66464139  d67f963e71bd825a4ea33100a7ca0c78116a83e9673a849c9a32d4fd29c424f5
NAThelper-NoNode-x86.exe    60944729  18368ec9fb5d6f65d9f2c18d37ed98c32ac200c8a630d3e0756ba78fa264d661

7. License
GNU General Public License v3 (GPL-3.0-only); see LICENSE.
