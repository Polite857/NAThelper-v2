# NAThelper v2.0.0

NAThelper 是 Windows 平台的 **NAT 穿透映射助手（IPv4）**，提供 STUN / UPnP 打洞、TCP+UDP 同数值端口隔离、PortSniper 定向打洞、IPv4 黑名单、BT 反吸血、PROXY protocol、通知脚本与托盘常驻。

> **v2.0.0 新特性**：绿色单文件（双击一个 EXE 即可运行，无需安装）、简体中文 / 英语界面即时切换、x64/x86 与内置/外置 Node.js 四个变体、GPLv3 许可证。
> 下载与校验值见 [GitHub Release v2.0.0](https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.0)；也可从 [60008 下载站](https://sip.newageos.top:60008/soft.html) 获取。

## 四个发行文件（任选其一）

| 产物 | 字节数 | SHA-256 | 适用系统 / 运行条件 |
|---|---:|---|---|
| `NAThelper-x64.exe` | 102,666,264 | `dd78b6e4fa771925fde62e152cbfdd84c46f7cf30c58ca4265d72f2a9b22dd12` | Windows 10 1809+ x64；内置 Node.js 24.24.0 + .NET 8；需系统 WebView2 Runtime |
| `NAThelper-x86.exe` | 97,740,629 | `49cbb140421194825427ddd4bb9a907cb07c7dfe00bd546ef020732a8e6813cb` | Windows 10 1809+ x86 或 x64（WOW64）；内置 Node.js 24.24.0 win-x86 + .NET 8；需系统 WebView2 Runtime |
| `NAThelper-NoNode-x64.exe` | 66,464,139 | `d67f963e71bd825a4ea33100a7ca0c78116a83e9673a849c9a32d4fd29c424f5` | Windows 10 1809+ x64；需本机 Node.js ≥ 20.12 + 系统 WebView2 Runtime；内置 .NET 8 |
| `NAThelper-NoNode-x86.exe` | 60,944,729 | `18368ec9fb5d6f65d9f2c18d37ed98c32ac200c8a630d3e0756ba78fa264d661` | Windows 10 1809+ x86 或 x64（WOW64）；需本机 Node.js ≥ 20.12 + 系统 WebView2 Runtime；内置 .NET 8 |

**如何选择：**

- 位数与系统一致优先选对应的内置 Node 版本：`NAThelper-x64.exe`（64 位 Windows）或 `NAThelper-x86.exe`（32 位 Windows，也可在 64 位 Windows 的 WOW64 下运行）；二者内置 Node.js 24.24.0 与 .NET 8 桌面运行时，无需预装 Node.js 或 .NET。
- 若机器上已安装 Node.js ≥ 20.12，且希望 EXE 更小，可选 `NAThelper-NoNode-x64.exe` / `NAThelper-NoNode-x86.exe`；缺失或版本过低时会显示明确的中/英文提示。
- 所有变体均需系统 **Microsoft Edge WebView2 Runtime**（不打包 Chromium/Electron；运行的是独立 WinForms 桌面窗口，不是 Edge 浏览器标签页）。
- 最低系统要求 Windows 10 1809+（含 Windows 11）；不支持 XP / Vista / 7（WebView2 Runtime 不可用）。
- 不使用管理员权限，不写系统目录、不装驱动、不弹安装向导；应用资源自释放到 `%TEMP%\NAThelper-v2.0.0-<pid>-<随机>`，退出时自动清理。

## 简体中文 / 英语切换

- 首次启动按系统语言自动选择：中文系 → 简体中文，其它 → 英语。
- 顶栏右侧 `简体中文 / English` 按钮与托盘菜单「界面语言」均可即时切换，界面文案、提示、错误、托盘菜单与日志同步更新；选择写入 `%APPDATA%\NAThelper\settings.json` 的 `uiLang` 字段，重启保持。
- 测试 / 自动化覆盖：`NATHELPER_LANG=zh-CN|en` 环境变量、`--lang=zh-CN|en` 命令行参数，以及 `%APPDATA%\NAThelper\ui-lang.txt` 信号文件（可用 `NATHELPER_USER_DATA` 更改用户配置目录）。

## 功能清单

- **STUN（RFC5389）**：默认 `106.55.38.133:60887`，UDP/TCP 指定本地端口探测，外部端口检查，XOR-MAPPED-ADDRESS。
- **UPnP**：SSDP 发现 → SOAP AddPortMapping → 回读校验 → DeletePortMapping，租期 3600s / 25 分钟续约，支持 WANIPConnection 与 WANPPPConnection。
- **TCP + UDP 同数值端口隔离**：路由键为 `协议:端口`，同一数值端口可同时建立 TCP 与 UDP 映射且互不串流；TCP 连接数不设人为上限。
- **转发与保活**：UDP 来源会话转发与空闲回收；TCP 每连接后端双向中继、半关闭、HTTP keeper 保活（30s HEAD，失败退避重连并 RST 防 TIME_WAIT）。
- **PROXY protocol**：TCP v2 / v1 源地址透传，注入输出流最前。
- **IPv4 黑名单**：单 IP / 通配 / 前缀 / CIDR / 起止范围；TCP 新连接 RST、UDP 新会话丢弃，按映射作用域。
- **BT 反吸血**：每映射 TCP 开关，同 IP ≥2 并发自动封禁 /32。
- **PortSniper**：探测 4096 窗口 / 64 端口块，并发 STUN 打洞，UDP 同 socket / TCP 同端口 listener + HTTP keeper 交接，丢活自动重狙击；启用 UPnP 时 TCP 命中后自动为锁定本地端口补路由器映射（双重 NAT 必需）。
- **通知脚本**：只读候选列表选择（校验扩展名/语法/非空）、按端口自动查找、失败退避重试、成功后每 10 分钟周期核对；相对路径按 `NATHELPER_BASE_DIR` 解析。
- **托盘与窗口**：最小化到托盘并释放 WebView2，后台转发不中断；托盘「界面语言」子菜单；本机 HTTP 服务仅绑定 `127.0.0.1` 随机端口 + 48 字符随机令牌。

## 系统要求与运行依赖

| 项 | 要求 |
|---|---|
| 操作系统 | Windows 10 1809+（x64 或 x86 / WOW64），含 Windows 11 |
| 浏览器内核 | 系统已安装 Microsoft Edge WebView2 Runtime（唯一外部运行时前置条件） |
| Node.js | `x64` / `x86` 变体内置 24.24.0；`NoNode-*` 变体需本机 ≥ 20.12.0 |
| .NET | 全部变体内置 .NET 8 桌面运行时，无需预装 |
| 权限 | 普通用户权限；Windows 防火墙与路由器/运营商放行需用户自行配置 |

## 快速使用

1. 从 [Release v2.0.0](https://github.com/Polite857/NAThelper-v2/releases/tag/v2.0.0) 或 [60008 下载站](https://sip.newageos.top:60008/soft.html) 下载四个 EXE 中适合的一个，双击运行（无需解压安装）。
2. 在「网络设置」中确认 STUN 服务器与 UPnP 开关，点击「探测窗口」可查看公网出口与当前端口块。
3. 新建映射：选 UDP/TCP、本地端口（留空自动分配）、服务地址/端口、映射名称、通知脚本、BT 反吸血、PROXY protocol；需要定向打洞时勾选「使用 PortSniper 模块」。
4. 在映射列表启动/停止/删除、查看连接表与黑名单；最小化可释放 WebView2 并驻留托盘，关闭窗口即停止全部映射并清理 UPnP 规则与临时目录。
5. 随时用顶栏或托盘菜单在简体中文 / English 之间切换。

更详细的逐项操作见 [使用说明](使用说明.txt)、[简体中文发布说明](docs/RELEASE-NOTES-v2.0.0.zh-CN.md) 与 [English release notes](docs/RELEASE-NOTES-v2.0.0.en.md)。

### 数据与设置位置

- 用户设置：`%APPDATA%\NAThelper\settings.json`（`NATHELPER_USER_DATA` 可覆盖），原子替换写盘；含界面语言、名称历史、通知脚本选择与表单字段。
- 旧版通知映射：`NAThelper-notify.ini`（UTF-16LE）只读导入；旧通知日志继续以 UTF-16LE 追加。
- WebView2 窗口缓存：`%LOCALAPPDATA%\NAThelper\WebView2`。
- 运行中的映射：仅内存，退出即停止并删除 UPnP；重启后不自动恢复映射本身。

## 构建与测试

```powershell
npm install --no-audit --no-fund
npm run typecheck      # 3 个 tsconfig 严格检查
npm test               # 15 文件 / 86 项
npm run test:e2e       # 7 项（系统 Edge）
npm run build:v2       # 产出 dist-v2/ 四个 EXE、build-info.json、SHA256SUMS.txt
node scripts\smoke-v2.mjs   # 四个 EXE 逐一真实窗口/语言/清理烟测
```

构建依赖 Node.js 26+、.NET SDK 8.0.302+ 与 Node Legacy v24.24.0 x64/x86 运行时模板（路径可通过 `NATHELPER_NODE_TEMPLATE_X64` / `NATHELPER_NODE_TEMPLATE_X86` 指定，见 `scripts/build-v2.mjs`）。发布用的四个 EXE 仅作为 Release 附件分发，不进入源码树。

## 已知限制

- 映射列表不跨重启自动持久化（与旧版一致）；配置、名称历史、通知脚本选择与界面语言持久化。
- 仅支持 IPv4；UPnP 只支持 WANIPConnection / WANPPPConnection；双重 NAT 需开启 UPnP。
- 未在真实 32 位 Windows 物理机上运行 x86 变体；x86 已在 64 位 Windows 11（WOW64）真实窗口验证（PE 头 `0x14c`）。
- 无 Authenticode 代码签名，SmartScreen 首次运行可能提示未知发布者；请使用上表 SHA-256 校验。
- 追加尾负载的 EXE 若被第三方 PE 修改工具重签名/重写，可能破坏尾部标签；请以官方发布哈希为准。
- 公网可达性还取决于 Windows 防火墙、路由器与运营商配置；TCP HTTP keeper 目标不可达时不自动回退 STUN 保活，重连后公网端点展示可能滞后。
- PortSniper TCP 锁定后不做周期同端口 STUN 核验（Windows/Node 同端口多出站 TCP 限制），改用 HTTP keeper + 连续失败重狙击；仅适用实测 4096/64 CGNAT 模型。

## 校验值

四个发行 EXE 的字节数与 SHA-256 见上文「四个发行文件」表；源码快照全部文件的 SHA-256 见仓库根目录 [SHA256SUMS.txt](SHA256SUMS.txt)（可用 `sha256sum -c SHA256SUMS.txt` 逐项校验）。

## 许可证

GNU General Public License v3（[GPL-3.0-only](LICENSE)）。本项目为自由软件，可依 GPLv3 条款使用、修改与再分发；第三方开发依赖的许可证以 `package-lock.json` 中各项声明为准。
