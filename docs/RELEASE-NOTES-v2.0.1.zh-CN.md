# NAThelper v2.0.1 发布说明（简体中文）

- 版本：2.0.1（标签 `v2.0.1`）
- 许可证：GNU General Public License v3（GPL-3.0-only）
- 仓库：https://github.com/Polite857/NAThelper-v2
- 下载：https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.1

## 本版更新

## v2.0.1 修复内容

1. **STUN 端口默认值纠正**：填写 STUN 服务器但省略端口时自动使用 STUN 协议默认端口 **3478**；显式端口仍按填写值生效。默认 STUN 服务器改为域名 **sip.newageos.top:60887**，不再依赖固定 IP。
2. **每次启动显示内置教程**：每次启动都会弹出 eMule / BT 类软件配置说明（中英双语、可滚动、明确关闭按钮），关闭仅针对本次会话，没有「不再显示」开关，下次启动仍会显示。
3. **STUN 域名仅解析 A 记录**：使用 DNS A 记录查询（`dns.resolve4`），拒绝 IPv6 字面量，不使用 AAAA 结果；无 A 记录或解析失败时给出明确错误。
4. **immortalWrt / OpenWrt（miniupnpd）UPnP 识别修复**：放宽 IGD 描述中 WANIPConnection / WANPPPConnection 的命名空间、版本与大小写匹配，收集多个 SSDP LOCATION 并逐一选取真正的网关，修复「网关描述中没有 WANIPConnection / WANPPPConnection 服务」误报。

1. **绿色单文件**：四个 EXE 均为 .NET 8 self-contained single-file WinForms 外壳 + 压缩应用负载尾标（`NATHPAK1`），双击即运行，无需安装/管理员权限/写系统目录。启动时释放到 `%TEMP%\NAThelper-v2.0.1-<pid>-<随机>`，退出时等待子进程解锁并自动清理，同时清理 3 天前的陈旧释放目录。
2. **简体中文 / 英语切换**：顶栏按钮与托盘「界面语言」子菜单即时切换，界面/提示/错误/托盘菜单/日志同步重译并持久化（`settings.json` 的 `uiLang`）；首次启动按系统语言自动选择；支持 `NATHELPER_LANG`、`--lang` 与 `%APPDATA%\NAThelper\ui-lang.txt` 覆盖。
3. **四个变体**：x64/x86 内置对应架构 Node.js 24.24.0；NoNode-x64/NoNode-x86 使用本机 Node.js ≥ 20.12 并给出中英双语缺失提示。全部变体内置 .NET 8 桌面运行时，需系统 WebView2 Runtime。
4. **既有功能完整保留**：STUN/UPnP、TCP+UDP 同端口隔离、HTTP keeper 保活、PROXY protocol v1/v2、IPv4 黑名单、BT 反吸血、PortSniper（含 TCP 命中后按 UPnP 开关补路由器映射、TCP 连接数无上限）、通知脚本只读候选列表、托盘生命周期与 127.0.0.1 随机令牌保护。
5. **许可证统一为 GPLv3**：`LICENSE` 为 GPLv3 全文，源码文件加 SPDX 头，`package.json` 与 `package-lock.json` 根包均为 `GPL-3.0-only`。

## 校验值（权威终值）

| 产物 | 字节数 | SHA-256 |
|---|---:|---|
| `NAThelper-x64.exe` | 102,666,402 | `b7c7b577da58ec96e5dd6f2a16d3f9e97c28557611b72fe590999ffe36eca426` |
| `NAThelper-x86.exe` | 97,739,796 | `b67b1252d83b7dc42f7fe035d2900764c24755ac26f9343eb104a85a40c68a02` |
| `NAThelper-NoNode-x64.exe` | 66,468,822 | `05ec13ab8e5b0317ba894d44cf38f3f9761acc401a192d98cb22b0a947e82055` |
| `NAThelper-NoNode-x86.exe` | 60,949,412 | `a46507e39fb75ed3844b2ca68d6673a2f4b231fa20203140b2fc3d899aecac54` |

## 验证结果

- `npm run typecheck` 通过（3 个 tsconfig）；`npm test` 15 文件 / 89 项通过；`npm run test:e2e` 7 项通过（系统 Edge）。
- 四个 EXE 逐一真实窗口烟测：中英切换与重启持久化、`--lang=en` 覆盖、内置/系统 Node 路径、临时目录释放与退出清理、基础 UDP 映射、优雅退出。
- 托盘生命周期 3 轮 ALL-PASS：最小化释放 WebView2、后台 UDP 转发不中断、恢复无重复 WebView、退出无残留。
- 未验证项：未在真实 32 位 Windows 物理机运行 x86 变体（仅 64 位 Windows 11 WOW64 实测）；无 Authenticode 代码签名；未从公网第三方节点完成入站可达性验证（依赖 Windows 防火墙/路由器/运营商）。

## 升级与兼容说明

- 本 v2.0.1 发布在新仓库 `Polite857/NAThelper-v2`，与旧 C/Win32 版 `Polite857/NAThelper`（v1.2.1）完全独立；请勿混用两个仓库的 Release 或标签。
- 运行中的映射保存在进程内存，退出即停；v2 不自动迁移旧版进程中的实时映射，仅只读导入旧 `NAThelper-notify.ini` 通知映射。
- 最低系统要求 Windows 10 1809+，需系统 Microsoft Edge WebView2 Runtime；不支持 XP / Vista / 7。

更多使用细节见 [README.md](../README.md) 与 [使用说明](../使用说明.txt)。