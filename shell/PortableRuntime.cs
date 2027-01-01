/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
using System.Globalization;
using System.IO.Compression;
using System.Text;

namespace NAThelper;

/// <summary>
/// 绿色单文件运行时：把内嵌的 NATHPAK1 资源包解压到用户临时目录，退出时清理。
/// 不写系统目录、不安装驱动、不弹安装向导。
/// </summary>
internal sealed class PortableRuntime : IDisposable
{
    private static readonly byte[] Magic = Encoding.ASCII.GetBytes("NATHPAK1");
    private const int FooterSize = 12;
    private const string TempPrefix = "NAThelper-v2.0.1-";

    public string Root { get; }
    public string NodeExe { get; }
    public string MainJs { get; }
    private bool _cleaned;

    private PortableRuntime(string root, string nodeExe, string mainJs)
    {
        Root = root;
        NodeExe = nodeExe;
        MainJs = mainJs;
    }

    public static PortableRuntime Extract()
    {
        CleanStaleDirectories();
        string exePath = Environment.ProcessPath ?? Application.ExecutablePath;
        using var file = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        if (file.Length <= FooterSize) throw new InvalidOperationException(L.Get("payloadMissing"));
        byte[] footer = new byte[FooterSize];
        file.Seek(-FooterSize, SeekOrigin.End);
        if (file.Read(footer, 0, FooterSize) != FooterSize) throw new InvalidOperationException(L.Get("payloadMissing"));
        var magic = footer.AsSpan(0, 8).ToArray();
        int payloadLength = BitConverter.ToInt32(footer, 8);
        if (!magic.AsSpan().SequenceEqual(Magic) || payloadLength < 1024 || payloadLength > 500 * 1024 * 1024)
            throw new InvalidOperationException(L.Get("payloadMissing"));
        if (file.Length - FooterSize < payloadLength) throw new InvalidOperationException(L.Get("payloadMissing"));
        file.Seek(-(long)FooterSize - payloadLength, SeekOrigin.End);
        using var gzip = new GZipStream(file, CompressionMode.Decompress, leaveOpen: true);
        using var input = new BinaryReader(gzip, Encoding.UTF8, leaveOpen: false);
        var headerMagic = input.ReadBytes(Magic.Length);
        if (!headerMagic.AsSpan().SequenceEqual(Magic)) throw new InvalidOperationException(L.Fmt("payloadInvalid", "header mismatch"));
        int count = input.ReadInt32();
        if (count < 1 || count > 4096) throw new InvalidOperationException(L.Fmt("payloadInvalid", "entry count " + count));

        string root = Path.Combine(Path.GetTempPath(), TempPrefix + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(root);
        try
        {
            for (int i = 0; i < count; i++)
            {
                ushort nameLen = input.ReadUInt16();
                byte[] nameBytes = input.ReadBytes(nameLen);
                string name = Encoding.UTF8.GetString(nameBytes);
                int dataLen = input.ReadInt32();
                if (dataLen < 0 || dataLen > 256 * 1024 * 1024) throw new InvalidOperationException("Invalid payload entry length.");
                string normalized = name.Replace('/', Path.DirectorySeparatorChar);
                string target = Path.GetFullPath(Path.Combine(root, normalized));
                string rootFull = Path.GetFullPath(root) + Path.DirectorySeparatorChar;
                if (!target.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Unsafe payload entry path: " + name);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                byte[] data = input.ReadBytes(dataLen);
                if (data.Length != dataLen) throw new InvalidOperationException("Truncated application payload.");
                File.WriteAllBytes(target, data);
            }
        }
        catch
        {
            try { Directory.Delete(root, recursive: true); } catch { /* ignore */ }
            throw;
        }

        string mainJs = Path.Combine(root, "app", "dist", "main", "main.js");
        if (!File.Exists(mainJs)) throw new InvalidOperationException("Extracted payload is missing app/dist/main/main.js.");
        string nodeExe = Path.Combine(root, "node", "node.exe");
        return new PortableRuntime(root, File.Exists(nodeExe) ? nodeExe : string.Empty, mainJs);
    }

    private static void CleanStaleDirectories()
    {
        try
        {
            string temp = Path.GetTempPath();
            DateTime cutoff = DateTime.UtcNow.AddDays(-3);
            foreach (string dir in Directory.EnumerateDirectories(temp, TempPrefix + "*"))
            {
                try
                {
                    if (Directory.GetLastWriteTimeUtc(dir) < cutoff) Directory.Delete(dir, recursive: true);
                }
                catch { /* 其它实例仍在使用或权限受限：忽略 */ }
            }
        }
        catch { /* ignore */ }
    }

    public void Dispose()
    {
        if (_cleaned) return;
        _cleaned = true;
        try
        {
            for (int attempt = 0; attempt < 12; attempt++)
            {
                try { if (Directory.Exists(Root)) Directory.Delete(Root, recursive: true); return; }
                catch { Thread.Sleep(250); }
            }
        }
        catch { /* 退出清理失败不应弹窗阻塞用户 */ }
    }
}
