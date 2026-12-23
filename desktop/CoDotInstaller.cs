using System;
using System.Diagnostics;
using System.IO;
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

            if (!silent)
            {
                DialogResult confirm = MessageBox.Show(
                    "即将安装 CoDot Dashboard v" + Version + "：\n\n"
                    + "• 安装路径：" + installDir + "\n"
                    + "• 自动创建桌面与开始菜单快捷方式\n"
                    + "• 自动安全配置 Codex MCP（若尚未配置，会先备份 config.toml）\n"
                    + "• 首次启动自动注入 v" + Version + " 宪章\n\n"
                    + "说明：休眠状态下唤醒 Dot 仍需你本机已配置的轻量唤醒邮件（[CoDot][WAKE]）。\n\n是否继续安装？",
                    "CoDot Dashboard 一键安装",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Information
                );
                if (confirm != DialogResult.Yes) return 0;
            }

            string detectedNode;
            if (!CheckNodeInstalled(out detectedNode))
            {
                if (!silent)
                {
                    string foundText = string.IsNullOrEmpty(detectedNode)
                        ? "未检测到 Node.js"
                        : "当前检测到 Node.js " + detectedNode + "，版本过低";
                    DialogResult openNode = MessageBox.Show(
                        foundText + "（需要 Node.js >= 22.13，推荐 Node 24 LTS）。\n是否打开 Node.js 官网下载页面？",
                        "缺少或版本过低的 Node.js",
                        MessageBoxButtons.YesNo,
                        MessageBoxIcon.Warning
                    );
                    if (openNode == DialogResult.Yes)
                    {
                        Process.Start(new ProcessStartInfo { FileName = "https://nodejs.org/", UseShellExecute = true });
                    }
                }
                return 2;
            }

            string tmpDir = Path.Combine(Path.GetTempPath(), "codot-setup-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(tmpDir);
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

                // Create CLI shim & add to User PATH (preserving REG_EXPAND_SZ)
                string binDir = Path.Combine(installDir, "bin");
                Directory.CreateDirectory(binDir);
                string cliMjs = Path.Combine(installDir, "src", "cli.mjs");
                File.WriteAllText(
                    Path.Combine(binDir, "codot.cmd"),
                    "@echo off\r\nnode \"" + cliMjs + "\" %*\r\n"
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
                string mcpMsg = RunNodeCli(cliMjs, "mcp-install");

                // Stage Codex native plugin without touching existing personal charter
                string pluginScript = Path.Combine(installDir, "scripts", "install-codex-plugin.ps1");
                if (File.Exists(pluginScript))
                {
                    RunHidden("powershell", "-NoProfile -ExecutionPolicy Bypass -File \"" + pluginScript + "\"");
                }

                // Launch CoDot tray app (auto-injects charter & opens dashboard)
                if (!silent && File.Exists(trayExe))
                {
                    Process.Start(new ProcessStartInfo { FileName = trayExe, WorkingDirectory = installDir, UseShellExecute = true });
                }

                if (!silent)
                {
                    MessageBox.Show(
                        "CoDot Dashboard v" + Version + " 安装完成！\n\n"
                        + "• 桌面快捷方式：CoDot Dashboard\n"
                        + "• MCP 配置：" + (string.IsNullOrWhiteSpace(mcpMsg) ? "已完成自动检测/配置" : mcpMsg.Trim()) + "\n"
                        + "• 若 Codex 正在运行，重启 Codex 即可加载 codot MCP 工具。",
                        "安装完成",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                }
                return 0;
            }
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

        private static bool CheckNodeInstalled(out string versionText)
        {
            versionText = "";
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "-v",
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                };
                using (Process p = Process.Start(psi))
                {
                    string outText = p.StandardOutput.ReadToEnd().Trim();
                    p.WaitForExit(3000);
                    versionText = outText;
                    if (p.ExitCode != 0) return false;
                    Match m = Regex.Match(outText, @"^v(\d+)\.(\d+)");
                    if (!m.Success) return false;
                    int major = int.Parse(m.Groups[1].Value);
                    int minor = int.Parse(m.Groups[2].Value);
                    return major > 22 || (major == 22 && minor >= 13);
                }
            }
            catch
            {
                return false;
            }
        }

        private static void StopExistingCoDotProcesses(string installDir)
        {
            try
            {
                foreach (Process p in Process.GetProcessesByName("CoDot"))
                {
                    try { p.Kill(); p.WaitForExit(2000); } catch { }
                }
            }
            catch { }

            // Stop any running node.exe daemon serving from this CoDot installation
            try
            {
                string escapedDir = installDir.Replace("'", "''");
                string ps = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | "
                    + "Where-Object { $_.CommandLine -like '*" + escapedDir + "*' -and $_.CommandLine -match 'cli\\.mjs\\s+serve' } | "
                    + "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
                RunHidden("powershell", "-NoProfile -Command \"" + ps.Replace("\"", "\\\"") + "\"");
            }
            catch { }
        }

        private static string RunNodeCli(string cliMjs, string arg)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "\"" + cliMjs + "\" " + arg,
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using (Process p = Process.Start(psi))
                {
                    string output = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(5000);
                    return output;
                }
            }
            catch
            {
                return "";
            }
        }

        private static void RunHidden(string fileName, string arguments)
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
                    p.WaitForExit(8000);
                }
            }
            catch { }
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
