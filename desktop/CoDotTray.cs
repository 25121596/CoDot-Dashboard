using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Threading;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace CoDotDesktop
{
    // All three fields come from the authenticated health response. Older
    // daemons omit them, so they continue to work without showing reminders.
    internal sealed class ReviewReminder
    {
        private long _lastSeq;
        private DateTime _nextAllowed;

        private static long Number(string body, string key)
        {
            long value;
            var match = Regex.Match(body, "\"" + key + @"""\s*:\s*([0-9]+)\s*[,}]");
            return Int64.TryParse(match.Groups[1].Value, out value) ? value : 0;
        }

        internal long DueCount(string body, bool enabled, DateTime now)
        {
            if (!enabled || now < _nextAllowed || String.IsNullOrEmpty(body)) return 0;
            long count = Number(body, "pending_final");
            if (count == 0) return 0;
            long seq = Number(body, "oldest_final_seq");
            if (seq == 0 || seq == _lastSeq || Number(body, "oldest_final_age_ms") < 30000) return 0;
            _lastSeq = seq;
            _nextAllowed = now.AddMinutes(2);
            return count;
        }
    }

    internal sealed class TrayApp : ApplicationContext
    {
        private readonly string _appRoot;
        private readonly string _dataDir;
        private readonly string _tokenPath;
        private readonly string _spoolDir;
        private readonly int _port = 4782;
        private readonly string _baseUrl;

        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _modeItem;
        private readonly ToolStripMenuItem _reminderItem;
        private readonly ReviewReminder _reminder = new ReviewReminder();
        private bool _reviewBalloon;
        private readonly Icon _iconOn;
        private readonly Icon _iconOff;
        private readonly System.Windows.Forms.Timer _syncTimer;

        private Process _daemonProcess;
        private bool _codotEnabled = true;
        private bool _daemonOnline = false;

        internal static int PortFor(string data)
        {
            int port;
            string raw = Environment.GetEnvironmentVariable("CODOT_PORT");
            if (String.IsNullOrWhiteSpace(raw))
            {
                try { raw = Regex.Match(File.ReadAllText(Path.Combine(data,"config.json")), @"""port""\s*:\s*(\d+)").Groups[1].Value; }
                catch { }
            }
            return Int32.TryParse(raw, out port) && port > 0 && port < 65536 ? port : 4782;
        }

        internal static bool Healthy(string url, out bool enabled)
        {
            string body;
            return ReadHealth(url, null, out enabled, out body);
        }

        private static bool ReadHealth(string url, string token, out bool enabled, out string body)
        {
            enabled = false;
            body = null;
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url + "/api/health");
                req.Timeout = req.ReadWriteTimeout = 1200;
                req.AllowAutoRedirect = false;
                req.Proxy = null;
                if (!String.IsNullOrEmpty(token)) req.Headers["Authorization"] = "Bearer " + token;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(resp.GetResponseStream()))
                {
                    body = reader.ReadToEnd();
                    enabled = body.Contains("\"codot_enabled\":true");
                    return resp.StatusCode == HttpStatusCode.OK && body.Contains("\"service\":\"codot-dashboard\"");
                }
            }
            catch { return false; }
        }

        public TrayApp()
        {
            _appRoot = ResolveAppRoot();
            string envData = Environment.GetEnvironmentVariable("CODOT_DATA_DIR");
            _dataDir = !string.IsNullOrWhiteSpace(envData)
                ? Path.GetFullPath(envData)
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "codot");
            _tokenPath = Path.Combine(_dataDir, "auth.token");
            _spoolDir = Path.Combine(_dataDir, "spool");
            _port = PortFor(_dataDir);
            _baseUrl = "http://127.0.0.1:" + _port;

            _iconOn = CreateStatusIcon(Color.FromArgb(63, 185, 80), Color.FromArgb(13, 17, 23));
            _iconOff = CreateStatusIcon(Color.FromArgb(139, 148, 158), Color.FromArgb(13, 17, 23));

            _modeItem = new ToolStripMenuItem("CoDot 模式：检测中...");
            _modeItem.Click += (s, e) => ToggleMode();

            string muted = Path.Combine(_dataDir, "tray-review.off");
            _reminderItem = new ToolStripMenuItem("终审等待 30 秒后提醒") {
                CheckOnClick = true, Checked = !File.Exists(muted)
            };
            _reminderItem.Click += (s, e) =>
            {
                try
                {
                    if (_reminderItem.Checked) File.Delete(muted);
                    else File.WriteAllText(muted, "");
                }
                catch (Exception)
                {
                    ShowNotice(2500, "CoDot 终审提醒", "设置未能保存，本次运行仍然有效。", ToolTipIcon.Warning);
                }
            };

            var menu = new ContextMenuStrip();
            var openItem = new ToolStripMenuItem("打开 CoDot Dashboard");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += (s, e) => OpenDashboard();

            var selfTestItem = new ToolStripMenuItem("运行回环自检");
            selfTestItem.Click += (s, e) => RunSelfTest();

            var spoolItem = new ToolStripMenuItem("打开 Spool 目录");
            spoolItem.Click += (s, e) => OpenFolder(_spoolDir);

            var stopAllItem = new ToolStripMenuItem("全部停工 (CANCEL)");
            stopAllItem.Click += (s, e) => StopAll();

            var quitItem = new ToolStripMenuItem("退出 CoDot");
            quitItem.Click += (s, e) => ExitApp();

            menu.Items.Add(openItem);
            menu.Items.Add(_modeItem);
            menu.Items.Add(_reminderItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(selfTestItem);
            menu.Items.Add(spoolItem);
            menu.Items.Add(stopAllItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(quitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = _iconOn,
                Text = "CoDot Dashboard",
                ContextMenuStrip = menu,
                Visible = true,
            };
            _trayIcon.DoubleClick += (s, e) => OpenDashboard();
            _trayIcon.BalloonTipClicked += (s, e) => { if (_reviewBalloon) OpenDashboard(); };

            EnsureDaemonAndOpen();

            _syncTimer = new System.Windows.Forms.Timer { Interval = 3000 };
            _syncTimer.Tick += (s, e) => SyncStatus();
            _syncTimer.Start();
        }

        private string ResolveAppRoot()
        {
            string envHome = Environment.GetEnvironmentVariable("CODOT_HOME");
            if (!string.IsNullOrWhiteSpace(envHome) && File.Exists(Path.Combine(envHome, "src", "cli.mjs")))
            {
                return Path.GetFullPath(envHome);
            }
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string parent = Directory.GetParent(exeDir.TrimEnd(Path.DirectorySeparatorChar)) != null
                ? Directory.GetParent(exeDir.TrimEnd(Path.DirectorySeparatorChar)).FullName
                : exeDir;
            if (File.Exists(Path.Combine(exeDir, "src", "cli.mjs"))) return exeDir;
            if (File.Exists(Path.Combine(parent, "src", "cli.mjs"))) return parent;
            throw new FileNotFoundException("Could not locate src\\cli.mjs next to CoDot.exe.");
        }

        private void EnsureDaemonAndOpen()
        {
            OpenDashboard();
            SyncStatus();
        }

        private void StartDaemon()
        {
            try
            {
                if (_daemonProcess != null && !_daemonProcess.HasExited) return;
                string cliPath = Path.Combine(_appRoot, "src", "cli.mjs");
                string nodePath = Path.Combine(_appRoot,"node-path.txt");
                string node = File.Exists(nodePath) ? File.ReadAllText(nodePath).Trim() : "node";
                var psi = new ProcessStartInfo
                {
                    FileName = File.Exists(node) ? node : "node",
                    Arguments = "\"" + cliPath + "\" serve",
                    WorkingDirectory = _appRoot,
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                psi.EnvironmentVariables["CODOT_PORT"] = _port.ToString();
                psi.EnvironmentVariables["CODOT_DATA_DIR"] = _dataDir;
                _daemonProcess = Process.Start(psi);
            }
            catch (Exception ex)
            {
                _daemonOnline = false;
                string msg = "无法启动 CoDot 后台服务（未找到 Node.js 或启动失败）。\n\n"
                    + "请确认已安装 Node.js >= 22.13（推荐 Node 24 LTS）并重启电脑或 Explorer 后再试。\n\n"
                    + "详情：" + ex.Message;
                ShowNotice(4000, "CoDot 启动失败", "未找到可用的 Node.js (>= 22.13)。", ToolTipIcon.Error);
                MessageBox.Show(msg, "CoDot Dashboard 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private bool CheckHealth()
        {
            return _daemonOnline = Healthy(_baseUrl, out _codotEnabled);
        }

        private void ShowNotice(int duration, string title, string message, ToolTipIcon icon, bool review = false)
        {
            _reviewBalloon = review;
            _trayIcon.ShowBalloonTip(duration, title, message, icon);
        }

        private void SyncStatus(bool notify = true)
        {
            // Probe an unknown listener anonymously before sending any token.
            string token = null, body;
            if (_daemonOnline && _reminderItem.Checked && notify)
            {
                try { token = ReadToken(); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            _daemonOnline = ReadHealth(_baseUrl, token, out _codotEnabled, out body);
            if (!_daemonOnline)
            {
                _trayIcon.Icon = _iconOff;
                _trayIcon.Text = "CoDot Dashboard (离线)";
                _modeItem.Text = "服务离线 — 点击重启";
            }
            else if (_codotEnabled)
            {
                _trayIcon.Icon = _iconOn;
                _trayIcon.Text = "CoDot Dashboard (ON)";
                _modeItem.Text = "CoDot 模式：ON（点击关闭）";
                long count = _reminder.DueCount(body, !String.IsNullOrEmpty(token), DateTime.UtcNow);
                if (count > 0)
                    ShowNotice(8000, "CoDot 终审提醒", count + " 项任务等待终审，点击打开看板。", ToolTipIcon.Info, true);
            }
            else
            {
                _trayIcon.Icon = _iconOff;
                _trayIcon.Text = "CoDot Dashboard (OFF)";
                _modeItem.Text = "CoDot 模式：OFF（点击开启）";
            }
        }

        private string ReadToken()
        {
            return File.Exists(_tokenPath) ? File.ReadAllText(_tokenPath).Trim() : "";
        }

        private string ApiPost(string path, string jsonBody)
        {
            var req = (HttpWebRequest)WebRequest.Create(_baseUrl + path);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Headers["Authorization"] = "Bearer " + ReadToken();
            req.Timeout = 4000;
            byte[] bytes = System.Text.Encoding.UTF8.GetBytes(jsonBody);
            req.ContentLength = bytes.Length;
            using (var stream = req.GetRequestStream())
            {
                stream.Write(bytes, 0, bytes.Length);
            }
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(resp.GetResponseStream()))
            {
                return reader.ReadToEnd();
            }
        }

        private void ToggleMode()
        {
            try
            {
                if (!_daemonOnline)
                {
                    StartDaemon();
                    Thread.Sleep(600);
                    SyncStatus();
                    return;
                }
                bool next = !_codotEnabled;
                ApiPost("/api/mode", "{\"enabled\":" + (next ? "true" : "false") + ",\"source\":\"tray\"}");
                SyncStatus(false);
                ShowNotice(1500, "CoDot Dashboard", "CoDot 模式已" + (next ? "开启 (ON)" : "关闭 (OFF)"), ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                ShowNotice(2500, "CoDot 操作失败", ex.Message, ToolTipIcon.Error);
            }
        }

        private void RunSelfTest()
        {
            try
            {
                ApiPost("/api/selftest", "{}");
                ShowNotice(2000, "CoDot 回环自检", "已发送一单回环自检任务，请在仪表盘查看结果。", ToolTipIcon.Info);
                OpenDashboard();
            }
            catch (Exception ex)
            {
                ShowNotice(2500, "自检失败", ex.Message, ToolTipIcon.Warning);
            }
        }

        private void StopAll()
        {
            try
            {
                ApiPost("/api/stop-all", "{\"reason\":\"Emergency stop from Windows tray\"}");
                ShowNotice(2000, "CoDot 全部停工", "已向所有进行中的任务广播 CANCEL。", ToolTipIcon.Warning);
            }
            catch (Exception ex)
            {
                ShowNotice(2500, "停工失败", ex.Message, ToolTipIcon.Error);
            }
        }

        private void OpenDashboard()
        {
            if (!CheckHealth())
            {
                StartDaemon();
                for (int i = 0; i < 60; i++)
                {
                    if (CheckHealth()) break;
                    Thread.Sleep(150);
                }
            }
            if (!_daemonOnline)
            {
                MessageBox.Show("未能连接本机 CoDot。请检查端口 " + _port + " 是否被其他应用占用，然后在托盘重试。", "CoDot 启动提示");
                return;
            }
            string token = ReadToken();
            string url = _baseUrl + "/#token=" + Uri.EscapeDataString(token);

            string[] browsers =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe"),
            };

            foreach (string browser in browsers)
            {
                if (File.Exists(browser))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = "--app=\"" + url + "\" --window-size=1320,840",
                        UseShellExecute = false,
                    });
                    return;
                }
            }

            Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }

        private void OpenFolder(string folder)
        {
            if (!Directory.Exists(folder)) Directory.CreateDirectory(folder);
            Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = "\"" + folder + "\"", UseShellExecute = true });
        }

        private void ExitApp()
        {
            _syncTimer.Stop();
            _trayIcon.Visible = false;
            try
            {
                if (_daemonProcess != null && !_daemonProcess.HasExited)
                {
                    _daemonProcess.Kill();
                    _daemonProcess.Dispose();
                }
            }
            catch
            {
                // Best effort cleanup
            }
            _iconOn.Dispose();
            _iconOff.Dispose();
            ExitThread();
        }

        private static Icon CreateStatusIcon(Color dotColor, Color bgColor)
        {
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.Clear(Color.Transparent);

                bool drewAppIcon = false;
                try
                {
                    using (var appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
                    {
                        if (appIcon != null)
                        {
                            g.DrawIcon(appIcon, new Rectangle(0, 0, 32, 32));
                            drewAppIcon = true;
                        }
                    }
                }
                catch { }

                if (!drewAppIcon)
                {
                    using (var bg = new SolidBrush(bgColor))
                    using (var ring = new Pen(Color.FromArgb(60, 255, 255, 255), 1.5f))
                    {
                        g.FillEllipse(bg, 2, 2, 28, 28);
                        g.DrawEllipse(ring, 2, 2, 28, 28);
                    }
                }

                // Draw crisp status dot badge in bottom-right corner (green=ON, gray=OFF)
                using (var dotBorder = new SolidBrush(Color.FromArgb(13, 17, 23)))
                using (var dot = new SolidBrush(dotColor))
                {
                    g.FillEllipse(dotBorder, 19, 19, 13, 13);
                    g.FillEllipse(dot, 21, 21, 9, 9);
                }
                IntPtr hIcon = bmp.GetHicon();
                return Icon.FromHandle(hIcon);
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            bool createdNew;
            using (var mutex = new Mutex(true, @"Local\CoDotDashboardTray", out createdNew))
            {
                if (!createdNew)
                {
                    // Second launch: just open dashboard window for the existing instance.
                    try
                    {
                        string envData = Environment.GetEnvironmentVariable("CODOT_DATA_DIR");
                        string dataDir = !string.IsNullOrWhiteSpace(envData)
                            ? Path.GetFullPath(envData)
                            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "codot");
                        int port = TrayApp.PortFor(dataDir);
                        bool enabled;
                        if (!TrayApp.Healthy("http://127.0.0.1:" + port, out enabled))
                        {
                            MessageBox.Show("请在系统托盘右键 CoDot，点击重启服务。","CoDot 暂未就绪");
                            return;
                        }
                        string tokenPath = Path.Combine(dataDir, "auth.token");
                        string token = File.Exists(tokenPath) ? File.ReadAllText(tokenPath).Trim() : "";
                        string url = "http://127.0.0.1:" + port + "/#token=" + Uri.EscapeDataString(token);
                        string[] browsers =
                        {
                            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe"),
                        };
                        foreach (string browser in browsers)
                        {
                            if (File.Exists(browser))
                            {
                                Process.Start(new ProcessStartInfo
                                {
                                    FileName = browser,
                                    Arguments = "--app=\"" + url + "\" --window-size=1320,840",
                                    UseShellExecute = false,
                                });
                                return;
                            }
                        }
                        Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
                    }
                    catch { }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayApp());
            }
        }
    }
}
