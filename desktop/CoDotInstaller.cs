using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

namespace CoDotInstaller
{
    internal static class Program
    {
        private const string Version = "0.2.0";
        private const string PayloadResourceName = "codot-payload.zip";

        [STAThread]
        private static int Main(string[] args)
        {
            bool silent = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string installDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                "codot"
            );

            string node = FindRuntime(installDir);
            if (!silent)
            {
                string runtime = node == null
                    ? "未找到兼容的 Node.js。将从 nodejs.org 下载并校验专用运行文件，仅供 CoDot 使用。\n"
                    : "已找到可用的 Node.js，无需下载运行环境。\n";
                if (MessageBox.Show("安装 CoDot Dashboard v" + Version + " 到\n" + installDir + "\n\n"
                    + runtime + "将创建快捷方式并配置 Codex。已有手动配置会保留。\n"
                    + "安装后自动打开本地看板。继续安装？", "CoDot Dashboard",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Information) != DialogResult.Yes) return 0;
            }
            else if (node == null) return 2; // Never initiate a download in silent mode.

            string tmpDir = Path.Combine(Path.GetTempPath(), "codot-setup-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(tmpDir);
                string stagedNode = null;
                if (node == null)
                {
                    stagedNode = Path.Combine(tmpDir, "node.exe");
                    DownloadRuntime(stagedNode);
                }
                string zipPath = Path.Combine(tmpDir, PayloadResourceName);

                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream res = asm.GetManifestResourceStream(PayloadResourceName))
                {
                    if (res == null)
                    {
                        throw new InvalidOperationException("Embedded payload missing from installer.");
                    }
                    using (FileStream fs = File.Create(zipPath))
                    {
                        res.CopyTo(fs);
                    }
                }

                string extractDir = Path.Combine(tmpDir, "extract");
                ZipFile.ExtractToDirectory(zipPath, extractDir);

                string sourceRoot = FindSourceRoot(extractDir);
                if (Directory.Exists(installDir))
                {
                    // Stop running tray and any daemon started from this installDir before replacing files
                    StopExistingCoDotProcesses(installDir);
                }
                Directory.CreateDirectory(installDir);
                CopyDirectory(sourceRoot, installDir);
                if (stagedNode != null)
                {
                    string runtimeDir = Directory.CreateDirectory(Path.Combine(installDir,"runtime")).FullName;
                    node = Path.Combine(runtimeDir, "node.exe");
                    File.Copy(stagedNode, node, true);
                }
                File.WriteAllText(Path.Combine(installDir, "node-path.txt"), node);


                // Create CLI shim & add to User PATH (preserving REG_EXPAND_SZ)
                string binDir = Path.Combine(installDir, "bin");
                Directory.CreateDirectory(binDir);
                string cliMjs = Path.Combine(installDir, "src", "cli.mjs");
                File.WriteAllText(
                    Path.Combine(binDir, "codot.cmd"),
                    "@echo off\r\nsetlocal\r\nset \"CODOT_NODE=node\"\r\nif exist \"%~dp0..\\runtime\\node.exe\" set \"CODOT_NODE=%~dp0..\\runtime\\node.exe\"\r\n\"%CODOT_NODE%\" \"%~dp0..\\src\\cli.mjs\" %*\r\n"
                );
                EnsureUserPath(binDir);

                // Create Desktop & Start Menu shortcuts pointing to dist\CoDot.exe
                string trayExe = Path.Combine(installDir, "dist", "CoDot.exe");
                if (File.Exists(trayExe))
                {
                    string desktopLnk = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.Desktop),
                        "CoDot Dashboard.lnk"
                    );
                    CreateShortcut(desktopLnk, trayExe, installDir, "CoDot Dashboard - Local Relay & Monitor");

                    string startMenuDir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.StartMenu),
                        "Programs"
                    );
                    CreateShortcut(
                        Path.Combine(startMenuDir, "CoDot Dashboard.lnk"),
                        trayExe,
                        installDir,
                        "CoDot Dashboard - Local Relay & Monitor"
                    );
                }

                // Register Windows uninstaller (Add/Remove Programs)
                RegisterUninstaller(installDir, trayExe);

                // Auto-configure Codex MCP safely (backs up config.toml; never overwrites manual [mcp_servers.codot])
                Directory.SetCurrentDirectory(installDir);
                bool configured = RunNodeCli(node, cliMjs, "mcp-install");

                // Stage Codex native plugin without touching existing personal charter
                string pluginScript = Path.Combine(installDir, "scripts", "install-codex-plugin.ps1");
                bool staged = false;
                if (File.Exists(pluginScript))
                {
                    staged = RunHidden(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"), "-NoProfile -ExecutionPolicy Bypass -File \"" + pluginScript + "\"");
                }

                // Launch CoDot tray app (auto-injects charter & opens dashboard)
                if (!silent && File.Exists(trayExe))
                {
                    Process.Start(new ProcessStartInfo { FileName = trayExe, WorkingDirectory = installDir, UseShellExecute = true });
                }

                if (!configured || !staged)
                {
                    if (!silent) MessageBox.Show("看板已安装。\n"
                        + (!configured ? "Codex 配置未完成，请在看板中点「快速开始」重试。\n" : "")
                        + (!staged ? "可选插件未暂存，仍可使用 MCP 接入。" : ""),
                        "CoDot 接入提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    if (!configured) return 3;
                }
                return 0;
            }
            catch (OperationCanceledException) { return 2; }
            catch (Exception ex)
            {
                if (!silent)
                {
                    MessageBox.Show("安装失败：\n" + ex.Message, "CoDot 安装错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return 1;
            }
            finally
            {
                try { if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, true); } catch { }
            }
        }

        private static bool Compatible(string file)
        {
            if (!File.Exists(file)) return false;
            return RunHidden(file, "-e \"require('node:sqlite'); const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||a===22&&b>=13?0:1)\"");
        }

        private static string FindRuntime(string installDir)
        {
            string local = Path.Combine(installDir, "runtime", "node.exe");
            if (Compatible(local)) return local;
            foreach (string raw in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                try
                {
                    string dir = raw.Trim().Trim('"');
                    if (!Path.IsPathRooted(dir)) continue;
                    string file = Path.Combine(dir, "node.exe");
                    if (Compatible(file)) return file;
                }
                catch { }
            }
            return null;
        }

        private static void VerifyRuntime(string file, bool arm)
        {
            string expected = arm
                ? "c7225670c3f477778e18c43a55867f7a0d76468221245e5981ab80eb953c8102"
                : "9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de";
            using (var sha = SHA256.Create())
            using (var input = File.OpenRead(file))
            {
                string hash = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
                if (hash != expected) throw new InvalidDataException("Node.js 文件校验失败，已停止安装。");
            }
        }

        private static void DownloadRuntime(string file)
        {
            if (!Environment.Is64BitOperatingSystem) throw new PlatformNotSupportedException("自动补齐运行环境需要 64 位 Windows。");
            bool arm = (Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432")
                ?? Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE")) == "ARM64";
            string url = "https://nodejs.org/dist/v24.18.0/win-" + (arm ? "arm64" : "x64") + "/node.exe";
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            using (var progress = new Form { Text = "CoDot · 准备运行环境", Width = 400, Height = 125,
                StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog,
                MaximizeBox = false, MinimizeBox = false })
            using (var client = new WebClient())
            {
                var bar = new ProgressBar { Dock = DockStyle.Bottom, Height = 18 };
                var label = new Label { Dock = DockStyle.Fill, TextAlign = System.Drawing.ContentAlignment.MiddleCenter,
                    Text = "正在连接 nodejs.org…" };
                progress.Controls.Add(label);
                progress.Controls.Add(bar);
                Exception failure = null;
                bool completed = false;
                client.DownloadProgressChanged += (sender,e) => {
                    bar.Value = Math.Max(0, Math.Min(100, e.ProgressPercentage));
                    label.Text = "正在下载 CoDot 专用 Node.js · " + (e.BytesReceived / 1048576) + " MB";
                };
                client.DownloadFileCompleted += (sender,e) => {
                    failure = e.Error;
                    completed = !e.Cancelled && failure == null;
                    progress.Close();
                };
                progress.Shown += (sender,e) => client.DownloadFileAsync(new Uri(url),file);
                progress.ShowDialog();
                if (failure != null) throw new IOException("下载失败。请检查网络后重试，或安装 Node.js 24 后再运行安装器。\n"+failure.Message);
                if (!completed) { client.CancelAsync(); throw new OperationCanceledException(); }
            }
            VerifyRuntime(file,arm);
            if (!Compatible(file)) throw new InvalidDataException("运行环境自检失败，未修改现有安装。");
        }

        private static void StopExistingCoDotProcesses(string installDir)
        {
            try
            {
                foreach (Process p in Process.GetProcessesByName("CoDot"))
                {
                    try
                    {
                        if (String.Equals(p.MainModule.FileName, Path.Combine(installDir,"dist","CoDot.exe"), StringComparison.OrdinalIgnoreCase))
                        { p.Kill(); p.WaitForExit(3000); }
                    }
                    catch { }
                }
            }
            catch { }

            // Stop any running node.exe daemon serving from this CoDot installation
            try
            {
                string cli = Path.Combine(installDir,"src","cli.mjs");
                string pattern = @"(?:^|\s)""?" + Regex.Escape(cli) + @"""?\s+serve(?:\s|$)";
                string ps = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | "
                    + "Where-Object { $_.CommandLine -match '" + pattern.Replace("'","''") + "' } | "
                    + "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
                RunHidden(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"), "-NoProfile -EncodedCommand " + Convert.ToBase64String(Encoding.Unicode.GetBytes(ps)));
            }
            catch { }
        }

        private static bool RunNodeCli(string node, string cliMjs, string arg)
        {
            return RunHidden(node, "\"" + cliMjs + "\" " + arg);
        }

        private static bool RunHidden(string fileName, string arguments)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = fileName,
                    Arguments = arguments,
                    CreateNoWindow = true,
                    UseShellExecute = false,
                };
                using (Process p = Process.Start(psi))
                {
                    if (!p.WaitForExit(15000)) { p.Kill(); return false; }
                    return p.ExitCode == 0;
                }
            }
            catch { return false; }
        }

        private static string FindSourceRoot(string extractDir)
        {
            if (File.Exists(Path.Combine(extractDir, "package.json"))) return extractDir;
            foreach (string dir in Directory.GetDirectories(extractDir))
            {
                if (File.Exists(Path.Combine(dir, "package.json"))) return dir;
            }
            throw new InvalidOperationException("Could not find package.json in extracted payload.");
        }

        private static void CopyDirectory(string sourceDir, string targetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(file));
                File.Copy(file, dest, true);
            }
            foreach (string sub in Directory.GetDirectories(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(sub));
                CopyDirectory(sub, dest);
            }
        }

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        private static extern IntPtr SendMessageTimeout(
            IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
            uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);

        private static void EnsureUserPath(string binDir)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey("Environment", true))
                {
                    if (key == null) return;
                    object rawObj = key.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames);
                    string raw = rawObj == null ? "" : rawObj.ToString();
                    RegistryValueKind kind = RegistryValueKind.ExpandString;
                    try
                    {
                        if (key.GetValue("Path") != null)
                        {
                            kind = key.GetValueKind("Path");
                        }
                    }
                    catch { }

                    bool exists = false;
                    string normTarget = binDir.Trim().TrimEnd('\\');
                    foreach (string part in raw.Split(';'))
                    {
                        string expanded = Environment.ExpandEnvironmentVariables(part.Trim()).TrimEnd('\\');
                        if (string.Equals(expanded, normTarget, StringComparison.OrdinalIgnoreCase))
                        {
                            exists = true;
                            break;
                        }
                    }
                    if (!exists)
                    {
                        string next = string.IsNullOrEmpty(raw) ? binDir : raw.TrimEnd(';') + ";" + binDir;
                        key.SetValue("Path", next, kind);
                        UIntPtr res;
                        SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "Environment", 2, 2000, out res);
                    }
                }
            }
            catch { }
        }

        private static void RegisterUninstaller(string installDir, string trayExe)
        {
            try
            {
                string uninstallScript = Path.Combine(installDir, "scripts", "uninstall.ps1");
                if (!File.Exists(uninstallScript)) return;
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Uninstall\CoDot"))
                {
                    if (key == null) return;
                    string iconPath = Path.Combine(installDir, "desktop", "codot.ico");
                    key.SetValue("DisplayName", "CoDot Dashboard");
                    key.SetValue("DisplayVersion", Version);
                    key.SetValue("Publisher", "CoDot Contributors");
                    key.SetValue("InstallLocation", installDir);
                    key.SetValue("DisplayIcon", File.Exists(iconPath) ? iconPath : trayExe);
                    key.SetValue("UninstallString",
                        "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"" + uninstallScript + "\" -InstallDir \"" + installDir + "\"");
                    key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                }
            }
            catch { }
        }

        private static void CreateShortcut(string shortcutPath, string targetPath, string workingDir, string description)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            dynamic shell = Activator.CreateInstance(shellType);
            dynamic shortcut = shell.CreateShortcut(shortcutPath);
            shortcut.TargetPath = targetPath;
            shortcut.WorkingDirectory = workingDir;
            shortcut.Description = description;
            shortcut.IconLocation = File.Exists(Path.Combine(workingDir, "desktop", "codot.ico"))
                ? Path.Combine(workingDir, "desktop", "codot.ico") + ",0"
                : targetPath + ",0";
            shortcut.Save();
        }
    }
}
