/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
using System.Globalization;
using System.Text;

namespace NAThelper;

internal enum UiLang { ZhCn, En }

internal static class L
{
    public static UiLang Lang { get; private set; } = UiLang.ZhCn;
    private static string UserDataDir
    {
        get
        {
            string? overrideDir = Environment.GetEnvironmentVariable("NATHELPER_USER_DATA");
            if (!string.IsNullOrWhiteSpace(overrideDir))
            {
                try { return Path.GetFullPath(overrideDir.Trim()); } catch { /* 回退到 APPDATA */ }
            }
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "NAThelper");
        }
    }
    internal static string LangFilePath => Path.Combine(UserDataDir, "ui-lang.txt");
    internal static string? ExplicitLangOverride { get; private set; }

    public static void Init()
    {
        Lang = LoadLang();
    }

    public static void Set(UiLang lang)
    {
        if (Lang == lang) return;
        Lang = lang;
        try { Directory.CreateDirectory(UserDataDir); File.WriteAllText(LangFilePath, ToCode(lang) + "\n", Encoding.UTF8); }
        catch { /* ignore */ }
    }

    /** 由 ui-lang.txt 监听同步，不回写文件，避免与文件监听形成循环。 */
    internal static void SyncFromDisk(UiLang lang) { Lang = lang; }

    public static string ToCode(UiLang lang) => lang == UiLang.En ? "en" : "zh-CN";

    public static UiLang ParseCode(string? code)
    {
        if (string.IsNullOrWhiteSpace(code)) return UiLang.ZhCn;
        string v = code.Trim().ToLowerInvariant();
        if (v.StartsWith("zh", StringComparison.Ordinal)) return UiLang.ZhCn;
        if (v == "en" || v.StartsWith("en-", StringComparison.Ordinal)) return UiLang.En;
        return UiLang.ZhCn;
    }

    private static UiLang LoadLang()
    {
        string? env = Environment.GetEnvironmentVariable("NATHELPER_LANG");
        if (!string.IsNullOrWhiteSpace(env)) { ExplicitLangOverride = env.Trim(); return ParseCode(env); }
        string[] args = Environment.GetCommandLineArgs();
        for (int i = 1; i < args.Length; i++)
        {
            string arg = args[i];
            string? cli = null;
            if (arg.StartsWith("--lang=", StringComparison.OrdinalIgnoreCase)) cli = arg.Substring(7);
            else if (arg.Equals("--lang", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) cli = args[++i];
            if (!string.IsNullOrWhiteSpace(cli)) { ExplicitLangOverride = cli.Trim(); return ParseCode(cli); }
        }
        try { if (File.Exists(LangFilePath)) return ParseCode(File.ReadAllText(LangFilePath, Encoding.UTF8)); }
        catch { /* ignore */ }
        // 与 Node 端一致：中文系 → 简体中文，其它 → 英语。
        return CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("zh", StringComparison.OrdinalIgnoreCase)
            ? UiLang.ZhCn : UiLang.En;
    }

    public static string Get(string key) => Lang == UiLang.En ? EN[key] : ZH[key];

    private static readonly Dictionary<string, string> ZH = new()
    {
        ["appTitle"] = "NAThelper · NAT 穿透映射助手",
        ["trayOpen"] = "打开 NAThelper",
        ["trayExit"] = "退出 NAThelper",
        ["trayLanguage"] = "界面语言",
        ["trayZh"] = "简体中文",
        ["trayEn"] = "English",
        ["trayText"] = "NAThelper · 已驻留托盘（WebView 已释放）",
        ["balloonTitle"] = "NAThelper",
        ["balloonText"] = "已最小化到托盘并释放 WebView；双击托盘图标可恢复。",
        ["startupFailed"] = "NAThelper 启动失败",
        ["entryMissing"] = "找不到后台入口文件：{0}\n请确认单文件程序包完整。",
        ["webviewMissing"] = "未检测到系统的 Microsoft Edge WebView2 Runtime。\n本程序不重复打包浏览器内核，请先安装 WebView2 Runtime。",
        ["nodeMissing"] = "找不到本机 Node.js 20.12 或更高版本。\n本变体不内置 Node.js，请安装 Node.js 20.12+，或设置 NATHELPER_NODE_PATH 指向 node.exe；\n也可改用内置 Node 的 NAThelper-x64.exe / NAThelper-x86.exe。",
        ["nodeTooOld"] = "本机 Node.js 版本过低（当前 {0}），需 20.12 或更高版本。\n请升级 Node.js，或使用内置 Node 的 NAThelper-x64.exe / NAThelper-x86.exe。",
        ["nodeVersionCheckFailed"] = "无法校验本机 Node.js 版本（{0}）。请确认 node.exe 可用。",
        ["readyTimeout"] = "本机 Node.js 后台服务启动超时。\n{0}",
        ["serviceExited"] = "NAThelper 本机 Node.js 后台服务已停止（退出码 {0}）。{1}",
        ["restoreFailedTitle"] = "NAThelper 恢复窗口失败",
        ["restoreFailed"] = "恢复窗口界面失败，后台映射和端口转发仍在运行。\n请再次点击托盘图标重试。\n\n{0}",
        ["payloadMissing"] = "单文件程序包损坏：内嵌应用资源缺失。",
        ["payloadInvalid"] = "单文件程序包损坏：{0}",
        ["webviewCreateFailed"] = "WebView2 未能创建（详见 %LOCALAPPDATA%\\NAThelper\\shell-diag.log）",
    };

    private static readonly Dictionary<string, string> EN = new()
    {
        ["appTitle"] = "NAThelper · NAT Traversal Mapping Assistant",
        ["trayOpen"] = "Open NAThelper",
        ["trayExit"] = "Exit NAThelper",
        ["trayLanguage"] = "Interface Language",
        ["trayZh"] = "简体中文",
        ["trayEn"] = "English",
        ["trayText"] = "NAThelper · Running in tray (WebView released)",
        ["balloonTitle"] = "NAThelper",
        ["balloonText"] = "Minimized to tray and WebView released; double-click the tray icon to restore.",
        ["startupFailed"] = "NAThelper failed to start",
        ["entryMissing"] = "Background entry file not found: {0}\nPlease verify the single-file package is intact.",
        ["webviewMissing"] = "Microsoft Edge WebView2 Runtime was not detected.\nThis portable app does not bundle a browser engine; please install WebView2 Runtime first.",
        ["nodeMissing"] = "Node.js 20.12 or newer was not found on this machine.\nThis variant does not bundle Node.js: install Node.js 20.12+, set NATHELPER_NODE_PATH to node.exe,\nor use NAThelper-x64.exe / NAThelper-x86.exe (with Node.js bundled).",
        ["nodeTooOld"] = "Installed Node.js is too old ({0}); version 20.12 or newer is required.\nUpgrade Node.js, or use NAThelper-x64.exe / NAThelper-x86.exe (with Node.js bundled).",
        ["nodeVersionCheckFailed"] = "Unable to verify the installed Node.js version ({0}). Please check node.exe.",
        ["readyTimeout"] = "Local Node.js service startup timed out.\n{0}",
        ["serviceExited"] = "NAThelper local Node.js service exited (code {0}).{1}",
        ["restoreFailedTitle"] = "NAThelper restore failed",
        ["restoreFailed"] = "Failed to restore the window UI; background mappings and port forwarding are still running.\nClick the tray icon again to retry.\n\n{0}",
        ["payloadMissing"] = "Corrupt single-file package: embedded application payload is missing.",
        ["payloadInvalid"] = "Corrupt single-file package: {0}",
        ["webviewCreateFailed"] = "WebView2 could not be created (see %LOCALAPPDATA%\\NAThelper\\shell-diag.log)",
    };

    public static string Fmt(string key, params object[] args) => string.Format(CultureInfo.InvariantCulture, Get(key), args);
}
