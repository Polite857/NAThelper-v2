/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
using System.Diagnostics;
using System.Globalization;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NAThelper;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        L.Init();
        PortableRuntime runtime;
        try { runtime = PortableRuntime.Extract(); }
        catch (Exception error)
        {
            MainForm.Diag("FAIL payload: " + error);
            MessageBox.Show(error.Message, L.Get("startupFailed"), MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        using (runtime)
        {
            AppDomain.CurrentDomain.ProcessExit += (_, _) => runtime.Dispose();
            Application.Run(new MainForm(runtime));
        }
    }
}

/// <summary>
/// 绿色单文件原生窗口：内嵌应用资源与（可选）Node 运行时，自释放到临时目录，退出时清理。
/// 窗体用系统的 WebView2 Runtime 显示本机 Node 服务提供的界面，不是 Edge 浏览器标签页。
/// 最小化 = 隐藏主窗口 + 驻留托盘 + 释放 WebView；关闭/托盘“退出” = 真正退出。
/// </summary>
internal sealed class MainForm : Form
{
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    private const int SwRestore = 9;
    private static readonly Version MinNodeVersion = new(20, 12, 0);

    private readonly PortableRuntime _runtime;
    private WebView2? _webView;
    private Task? _webViewTask;
    private int _uiEpoch;
    private bool _disposingWebView;
    private readonly StringBuilder _stderr = new();
    private Process? _node;
    private TaskCompletionSource<string>? _ready;
    private bool _exiting;
    private bool _inTray;
    private string? _appUrl;
    private NotifyIcon? _trayIcon;
    private ContextMenuStrip? _trayMenu;
    private ToolStripMenuItem? _openItem;
    private ToolStripMenuItem? _exitItem;
    private ToolStripMenuItem? _langMenu;
    private ToolStripMenuItem? _langZhItem;
    private ToolStripMenuItem? _langEnItem;
    private System.Windows.Forms.Timer? _langWatchTimer;
    private DateTime _langFileStamp = DateTime.MinValue;

    public MainForm(PortableRuntime runtime)
    {
        _runtime = runtime;
        Text = L.Get("appTitle");
        ClientSize = new Size(1264, 815);
        MinimumSize = new Size(880, 680);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(241, 245, 249);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* 可选图标 */ }

        Shown += async (_, _) =>
        {
            try { await StartAsync(); }
            catch (Exception error) { Fail(error); }
        };
        FormClosing += (_, _) =>
        {
            _exiting = true;
            DisposeLangWatch();
            DisposeTray();
            DisposeWebView();
            StopNode();
        };
        FormClosed += (_, _) => { DisposeTray(); DisposeWebView(); _runtime.Dispose(); };
        Resize += (_, _) =>
        {
            if (WindowState != FormWindowState.Minimized || _exiting || _inTray) return;
            try { BeginInvoke(new Action(EnterTray)); } catch { /* 窗口正在销毁 */ }
        };
    }

    internal static void Diag(string message)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NAThelper");
            Directory.CreateDirectory(dir);
            string path = Path.Combine(dir, "shell-diag.log");
            try { if (File.Exists(path) && new FileInfo(path).Length > 1024 * 1024) File.WriteAllText(path, string.Empty); }
            catch { /* 诊断日志轮转失败不影响主流程 */ }
            File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + "\r\n");
        }
        catch { /* 诊断日志失败不影响主流程 */ }
    }

    private void StartLangWatch()
    {
        if (_langWatchTimer != null) return;
        // 只跟踪启动之后的文件变化，避免启动前的 ui-lang.txt 覆盖 NATHELPER_LANG / --lang 覆盖值。
        try
        {
            string path = L.LangFilePath;
            if (File.Exists(path)) _langFileStamp = File.GetLastWriteTimeUtc(path);
        }
        catch { /* ignore */ }
        var timer = new System.Windows.Forms.Timer { Interval = 1000 };
        timer.Tick += (_, _) => SyncLangFromDisk();
        _langWatchTimer = timer;
        timer.Start();
    }

    private void DisposeLangWatch()
    {
        var timer = _langWatchTimer;
        _langWatchTimer = null;
        if (timer == null) return;
        try { timer.Stop(); timer.Dispose(); } catch { /* ignore */ }
    }

    /** Web 界面切换语言时同步更新托盘菜单与外壳弹窗语言；不回写文件以免与 Node 互相触发。 */
    private void SyncLangFromDisk()
    {
        if (_exiting) return;
        try
        {
            string path = L.LangFilePath;
            if (!File.Exists(path)) return;
            DateTime stamp = File.GetLastWriteTimeUtc(path);
            if (stamp == _langFileStamp) return;
            _langFileStamp = stamp;
            UiLang diskLang = L.ParseCode(File.ReadAllText(path, Encoding.UTF8));
            if (diskLang == L.Lang) return;
            L.SyncFromDisk(diskLang);
            Text = L.Get("appTitle");
            RefreshTrayLabels();
            Diag("SyncLangFromDisk -> " + L.ToCode(diskLang));
        }
        catch (Exception error) { Diag("SyncLangFromDisk error: " + error.Message); }
    }

    private async Task StartAsync()
    {
        StartLangWatch();
        string url = await StartNodeAsync();
        if (_exiting) return;
        _appUrl = url;
        await EnsureWebViewAsync();
    }

    private async Task EnsureWebViewAsync()
    {
        for (int attempt = 0; attempt < 2 && !_exiting && !_inTray && _appUrl != null && _webView == null; attempt++)
        {
            Task task = _webViewTask != null && !_webViewTask.IsCompleted
                ? _webViewTask
                : (_webViewTask = CreateWebViewAsync(_uiEpoch));
            await task;
            if (ReferenceEquals(_webViewTask, task)) _webViewTask = null;
        }
        if (!_exiting && !_inTray && _appUrl != null && _webView == null)
            throw new InvalidOperationException(L.Get("webviewCreateFailed"));
    }

    private async Task CreateWebViewAsync(int epoch)
    {
        if (_exiting || _inTray || _appUrl == null || epoch != _uiEpoch) return;
        string webData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NAThelper", "WebView2");
        Directory.CreateDirectory(webData);
        CoreWebView2Environment environment;
        try
        {
            var envOptions = new CoreWebView2EnvironmentOptions();
            string extraArgs = Environment.GetEnvironmentVariable("NATHELPER_WEBVIEW2_ARGS") ?? string.Empty;
            if (extraArgs.Length > 0) envOptions.AdditionalBrowserArguments = extraArgs;
            environment = await CoreWebView2Environment.CreateAsync(null, webData, envOptions);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            throw new InvalidOperationException(L.Get("webviewMissing"));
        }
        if (_exiting || _inTray || epoch != _uiEpoch) return;

        var webView = new WebView2 { Dock = DockStyle.Fill };
        _webView = webView;
        Controls.Add(webView);
        try
        {
            await webView.EnsureCoreWebView2Async(environment);
        }
        catch
        {
            bool cancelled = _exiting || _inTray || epoch != _uiEpoch || !ReferenceEquals(_webView, webView);
            if (ReferenceEquals(_webView, webView)) DisposeWebView();
            if (cancelled) return;
            throw;
        }
        if (_exiting || _inTray || epoch != _uiEpoch || !ReferenceEquals(_webView, webView))
        {
            if (!webView.IsDisposed) { try { Controls.Remove(webView); webView.Dispose(); } catch { /* ignore */ } }
            return;
        }

        CoreWebView2 core = webView.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = true;
        core.Settings.AreBrowserAcceleratorKeysEnabled = true;
        core.DocumentTitleChanged += (_, _) =>
        {
            if (!ReferenceEquals(_webView?.CoreWebView2, core)) return;
            string title = core.DocumentTitle;
            if (!string.IsNullOrWhiteSpace(title)) Text = title;
        };
        core.NewWindowRequested += (_, args) => { args.Handled = true; };
        core.WindowCloseRequested += (_, _) =>
        {
            if (_disposingWebView || _inTray || _exiting || !ReferenceEquals(_webView?.CoreWebView2, core)) return;
            Close();
        };
        core.NavigationStarting += (_, args) =>
        {
            Uri uri;
            if (Uri.TryCreate(args.Uri, UriKind.Absolute, out uri!) && uri.Scheme == Uri.UriSchemeHttp && uri.Host == "127.0.0.1") return;
            args.Cancel = true;
        };
        core.Navigate(_appUrl);
    }

    private void DisposeWebView()
    {
        WebView2? webView = _webView;
        _webView = null;
        if (webView == null) return;
        _disposingWebView = true;
        try { try { Controls.Remove(webView); } catch { /* ignore */ } try { webView.Dispose(); } catch { /* ignore */ } }
        finally { _disposingWebView = false; }
    }

    private void EnterTray()
    {
        if (_exiting || _inTray) return;
        if (WindowState != FormWindowState.Minimized) return;
        Diag("EnterTray start");
        _inTray = true;
        _uiEpoch++;
        _webViewTask = null;
        DisposeWebView();
        // 必须先清掉最小化标志，再 Hide；保留 WS_MINIMIZE 会让后续恢复卡在不可见状态。
        WindowState = FormWindowState.Normal;
        try { Hide(); } catch (Exception error) { Diag("Hide error: " + error); }
        try { ShowTrayIcon(); Diag("EnterTray done trayVisible=" + (_trayIcon != null && _trayIcon.Visible)); }
        catch (Exception error) { Diag("ShowTrayIcon error: " + error); throw; }
    }

    private void RefreshTrayLabels()
    {
        if (_openItem != null) _openItem.Text = L.Get("trayOpen");
        if (_exitItem != null) _exitItem.Text = L.Get("trayExit");
        if (_langMenu != null) _langMenu.Text = L.Get("trayLanguage");
        if (_langZhItem != null) _langZhItem.Checked = L.Lang == UiLang.ZhCn;
        if (_langEnItem != null) _langEnItem.Checked = L.Lang == UiLang.En;
        if (_trayIcon != null)
        {
            string trayText = L.Get("trayText");
            string? smokeLabel = Environment.GetEnvironmentVariable("NATHELPER_TRAY_LABEL");
            if (!string.IsNullOrWhiteSpace(smokeLabel)) trayText += " " + smokeLabel.Trim();
            _trayIcon.Text = trayText.Length > 127 ? trayText[..127] : trayText;
            _trayIcon.BalloonTipTitle = L.Get("balloonTitle");
            _trayIcon.BalloonTipText = L.Get("balloonText");
        }
    }

    private void ShowTrayIcon()
    {
        if (_trayIcon != null)
        {
            _trayIcon.Visible = true;
            RefreshTrayLabels();
            return;
        }
        _trayMenu = new ContextMenuStrip();
        _openItem = new ToolStripMenuItem(L.Get("trayOpen"));
        _openItem.Click += (_, _) => OnRestoreRequested();
        _langMenu = new ToolStripMenuItem(L.Get("trayLanguage"));
        _langZhItem = new ToolStripMenuItem(L.Get("trayZh")) { CheckOnClick = false };
        _langEnItem = new ToolStripMenuItem(L.Get("trayEn")) { CheckOnClick = false };
        _langZhItem.Click += (_, _) => SetLanguage(UiLang.ZhCn);
        _langEnItem.Click += (_, _) => SetLanguage(UiLang.En);
        _langMenu.DropDownItems.Add(_langZhItem);
        _langMenu.DropDownItems.Add(_langEnItem);
        _exitItem = new ToolStripMenuItem(L.Get("trayExit"));
        _exitItem.Click += (_, _) => ExitFromTray();
        _trayMenu.Items.Add(_openItem);
        _trayMenu.Items.Add(_langMenu);
        _trayMenu.Items.Add(new ToolStripSeparator());
        _trayMenu.Items.Add(_exitItem);

        Diag("ShowTrayIcon creating NotifyIcon, formIcon=" + (Icon != null));
        string trayText = L.Get("trayText");
        string? smokeLabel = Environment.GetEnvironmentVariable("NATHELPER_TRAY_LABEL");
        if (!string.IsNullOrWhiteSpace(smokeLabel)) trayText += " " + smokeLabel.Trim();
        _trayIcon = new NotifyIcon
        {
            Icon = Icon ?? SystemIcons.Application,
            Text = trayText.Length > 127 ? trayText[..127] : trayText,
            ContextMenuStrip = _trayMenu,
            Visible = true,
        };
        _trayIcon.Click += (_, _) => { Diag("tray Click event"); OnRestoreRequested(); };
        _trayIcon.DoubleClick += (_, _) => { Diag("tray DoubleClick event"); OnRestoreRequested(); };
        _trayIcon.BalloonTipTitle = L.Get("balloonTitle");
        _trayIcon.BalloonTipText = L.Get("balloonText");
        RefreshTrayLabels();
        Diag("ShowTrayIcon Visible=" + _trayIcon.Visible + " text=" + _trayIcon.Text);
        try { _trayIcon.ShowBalloonTip(1200); } catch { /* ignore */ }
    }

    private void SetLanguage(UiLang lang)
    {
        L.Set(lang);
        Text = L.Get("appTitle");
        RefreshTrayLabels();
        // 同步到 Node 设置与当前页面，立即生效。
        if (_appUrl == null) return;
        try
        {
            var uri = new Uri(_appUrl);
            string token = Regex.Match(uri.Query, @"[?&]token=([^&]+)").Groups[1].Value;
            if (string.IsNullOrEmpty(token)) return;
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
            var request = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{uri.Port}/api/invoke")
            {
                Content = new StringContent("{\"method\":\"setUiLang\",\"args\":[" + JsonSerializer.Serialize(L.ToCode(lang)) + "]}", Encoding.UTF8, "application/json"),
            };
            request.Headers.Add("X-NAThelper-Token", token);
            // 同步等待请求结束：HttpClient 立即释放会让 fire-and-forget 的 SendAsync 被取消，
            // 导致 settings.json 未更新、重启后语言回退。
            using var response = client.Send(request);
            if (!response.IsSuccessStatusCode) Diag("setUiLang HTTP " + (int)response.StatusCode);
        }
        catch (Exception error) { Diag("setUiLang failed: " + error.Message); }
    }

    private void DisposeTray()
    {
        NotifyIcon? tray = _trayIcon;
        _trayIcon = null;
        if (tray != null)
        {
            try { tray.Visible = false; } catch { /* ignore */ }
            try { tray.Dispose(); } catch { /* ignore */ }
        }
        try { _trayMenu?.Dispose(); } catch { /* ignore */ }
        _trayMenu = null;
        _openItem = null; _exitItem = null; _langMenu = null; _langZhItem = null; _langEnItem = null;
    }

    private async void OnRestoreRequested()
    {
        Diag("OnRestoreRequested inTray=" + _inTray + " exiting=" + _exiting);
        try { await RestoreFromTrayAsync(); Diag("Restore finished inTray=" + _inTray + " visible=" + Visible); }
        catch (Exception error)
        {
            Diag("Restore error: " + error);
            if (_exiting) return;
            _inTray = true;
            try { ShowTrayIcon(); } catch { /* ignore */ }
            MessageBox.Show(this, L.Fmt("restoreFailed", error.Message), L.Get("restoreFailedTitle"), MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private async Task RestoreFromTrayAsync()
    {
        if (!_inTray || _exiting) return;
        Diag("RestoreFromTrayAsync start");
        _inTray = false;
        if (_trayIcon != null) _trayIcon.Visible = false;
        if (!Visible) Show();
        if (WindowState != FormWindowState.Normal) WindowState = FormWindowState.Normal;
        try { ShowWindow(Handle, SwRestore); } catch { /* ignore */ }
        BringToFront(); Activate();
        Diag("Restore window shown, calling EnsureWebViewAsync");
        await EnsureWebViewAsync();
        Diag("EnsureWebViewAsync returned webView=" + (_webView != null));
    }

    private void ExitFromTray()
    {
        _exiting = true;
        DisposeTray();
        try { Close(); } catch { /* ignore */ }
    }

    private async Task<string> StartNodeAsync()
    {
        string entry = _runtime.MainJs;
        if (!File.Exists(entry)) throw new FileNotFoundException(L.Fmt("entryMissing", entry));
        string? node = FindNode();
        if (node == null) throw new FileNotFoundException(L.Get("nodeMissing"));
        Version? version = ReadNodeVersion(node);
        if (version != null && version < MinNodeVersion)
            throw new InvalidOperationException(L.Fmt("nodeTooOld", version.ToString()));
        if (version == null) throw new InvalidOperationException(L.Fmt("nodeVersionCheckFailed", node));

        var info = new ProcessStartInfo
        {
            FileName = node,
            WorkingDirectory = Path.GetDirectoryName(entry)!,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        info.Environment["NATHELPER_SINGLE_FILE"] = "1";
        // 仅当用户显式通过 NATHELPER_LANG / --lang 指定时覆盖 Node 的语言解析；
        // 否则让 Node 按 settings.json > ui-lang.txt > 系统语言 解析，避免外壳覆盖持久化设置。
        if (L.ExplicitLangOverride != null) info.Environment["NATHELPER_LANG"] = L.ExplicitLangOverride;
        else info.Environment.Remove("NATHELPER_LANG");
        info.Environment["NATHELPER_NODE_KIND"] = string.Equals(node, _runtime.NodeExe, StringComparison.OrdinalIgnoreCase) ? "embedded" : "system";
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NATHELPER_BASE_DIR")))
            info.Environment["NATHELPER_BASE_DIR"] = Path.GetDirectoryName(Application.ExecutablePath) ?? AppContext.BaseDirectory;
        info.ArgumentList.Add(entry);
        info.ArgumentList.Add("--shell");
        var process = new Process { StartInfo = info, EnableRaisingEvents = true };
        _ready = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        process.OutputDataReceived += (_, args) =>
        {
            if (args.Data == null || !args.Data.StartsWith("NAThelper_READY ", StringComparison.Ordinal)) return;
            try
            {
                using JsonDocument doc = JsonDocument.Parse(args.Data.Substring("NAThelper_READY ".Length));
                string? url = doc.RootElement.TryGetProperty("url", out JsonElement value) ? value.GetString() : null;
                string? lang = doc.RootElement.TryGetProperty("lang", out JsonElement langValue) ? langValue.GetString() : null;
                if (!string.IsNullOrWhiteSpace(url)) _ready.TrySetResult(url);
                if (!string.IsNullOrWhiteSpace(lang)) ApplyNodeLang(lang);
            }
            catch (Exception error)
            {
                _ready.TrySetException(new InvalidOperationException("NAThelper_READY JSON parse failed: " + error.Message));
            }
        };
        process.ErrorDataReceived += (_, args) =>
        {
            if (args.Data == null) return;
            lock (_stderr) { if (_stderr.Length < 20000) _stderr.AppendLine(args.Data); }
        };
        process.Exited += (_, _) =>
        {
            _ready.TrySetException(new InvalidOperationException(BuildExitMessage(process.ExitCode)));
            if (!_exiting)
            {
                try { if (IsHandleCreated && !IsDisposed) BeginInvoke(new Action(HandleUnexpectedExit)); }
                catch (InvalidOperationException) { /* 窗口正在关闭 */ }
            }
        };
        if (!process.Start()) throw new InvalidOperationException("Unable to start Node.js background service.");
        _node = process;
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        try { return await _ready.Task.WaitAsync(TimeSpan.FromSeconds(15)); }
        catch (TimeoutException) { throw new InvalidOperationException(L.Fmt("readyTimeout", GetStderr())); }
        catch (InvalidOperationException) { throw new InvalidOperationException(BuildExitMessage(_node?.HasExited == true ? _node.ExitCode : null)); }
    }

    private string GetStderr() { lock (_stderr) return _stderr.ToString().Trim(); }

    /** 外壳初始语言可能与 Node 解析出的生效语言不同（例如 settings.json 优先于 ui-lang.txt），就绪后对齐。 */
    private void ApplyNodeLang(string code)
    {
        if (IsHandleCreated && !IsDisposed)
        {
            try { BeginInvoke(new Action(() => ApplyNodeLangOnUiThread(code))); return; }
            catch (InvalidOperationException) { /* 窗口正在销毁 */ }
        }
        ApplyNodeLangOnUiThread(code);
    }

    private void ApplyNodeLangOnUiThread(string code)
    {
        if (_exiting) return;
        UiLang lang = L.ParseCode(code);
        try
        {
            string path = L.LangFilePath;
            if (File.Exists(path)) _langFileStamp = File.GetLastWriteTimeUtc(path);
        }
        catch { /* ignore */ }
        if (lang != L.Lang)
        {
            L.SyncFromDisk(lang);
            Text = L.Get("appTitle");
            RefreshTrayLabels();
            Diag("ApplyNodeLang -> " + L.ToCode(lang));
        }
    }

    private string BuildExitMessage(int? exitCode)
    {
        string detail = GetStderr();
        return L.Fmt("serviceExited", exitCode?.ToString(CultureInfo.InvariantCulture) ?? "?", detail.Length > 0 ? "\n\n" + detail : string.Empty);
    }

    private static Version? ReadNodeVersion(string node)
    {
        try
        {
            var info = new ProcessStartInfo
            {
                FileName = node,
                Arguments = "--version",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using var p = Process.Start(info);
            if (p == null) return null;
            string output = p.StandardOutput.ReadToEnd().Trim();
            p.WaitForExit(3000);
            var match = Regex.Match(output, @"^v?(\d+)\.(\d+)\.(\d+)");
            if (!match.Success) return null;
            return new Version(int.Parse(match.Groups[1].Value), int.Parse(match.Groups[2].Value), int.Parse(match.Groups[3].Value));
        }
        catch { return null; }
    }

    private void HandleUnexpectedExit()
    {
        if (_exiting) return;
        _exiting = true;
        DisposeTray();
        DisposeWebView();
        StopNode();
        MessageBox.Show(this, BuildExitMessage(_node?.HasExited == true ? _node.ExitCode : null), L.Get("startupFailed"), MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    private void Fail(Exception error)
    {
        Diag("FAIL startup: " + error);
        if (_exiting) return;
        _exiting = true;
        DisposeTray();
        DisposeWebView();
        StopNode();
        MessageBox.Show(this, error.Message, L.Get("startupFailed"), MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    private void StopNode()
    {
        Process? process = _node; _node = null;
        if (process == null) return;
        try
        {
            if (!process.HasExited)
            {
                try { process.StandardInput.Close(); } catch { /* ignore */ }
                if (!process.WaitForExit(5000)) { process.Kill(entireProcessTree: true); process.WaitForExit(1500); }
            }
        }
        catch { /* 清理失败不应阻止窗口关闭 */ }
        finally { try { process.Dispose(); } catch { /* ignore */ } }
    }

    private static bool IsFile(string? path) => !string.IsNullOrWhiteSpace(path) && File.Exists(path);

    private string? FindNode()
    {
        string? explicitPath = Environment.GetEnvironmentVariable("NATHELPER_NODE_PATH");
        if (IsFile(explicitPath)) return explicitPath;
        if (!string.IsNullOrEmpty(_runtime.NodeExe)) return _runtime.NodeExe;
        string? path = Environment.GetEnvironmentVariable("PATH");
        if (!string.IsNullOrWhiteSpace(path))
        {
            foreach (string dir in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim().Trim('"'), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { /* 忽略 PATH 中无效项 */ }
            }
        }
        string[] roots =
        {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        };
        foreach (string root in roots)
        {
            if (string.IsNullOrWhiteSpace(root)) continue;
            string candidate = Path.Combine(root, "nodejs", "node.exe");
            if (File.Exists(candidate)) return candidate;
            candidate = Path.Combine(root, "Programs", "nodejs", "node.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }
}
