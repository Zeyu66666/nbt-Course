using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("nbt-Course")]
[assembly: AssemblyDescription("nbt-Course 本地辅助选课工具")]
[assembly: AssemblyProduct("nbt-Course")]
[assembly: AssemblyVersion("1.1.0.0")]
[assembly: AssemblyFileVersion("1.1.0.0")]

namespace JwxtLauncher
{
    static class Program
    {
        private static string ComputeDirHash(string path)
        {
            using (var sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToLowerInvariant()));
                var sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++) sb.Append(bytes[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static string ExtractJsonString(string json, string key)
        {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"])*)\"");
            if (!m.Success) return null;
            return Regex.Unescape(m.Groups[1].Value);
        }

        private static int ExtractJsonInt(string json, string key)
        {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(\\d+)");
            int val;
            return m.Success && int.TryParse(m.Groups[1].Value, out val) ? val : 0;
        }

        private static string FindBrowser(string dataDir)
        {
            string custom = null;
            try
            {
                string cfgPath = Path.Combine(dataDir, "config.json");
                if (File.Exists(cfgPath))
                {
                    custom = ExtractJsonString(File.ReadAllText(cfgPath, Encoding.UTF8), "browserPath");
                }
            }
            catch { }

            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                custom,
                Environment.GetEnvironmentVariable("CHROME_PATH"),
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                string.IsNullOrEmpty(localApp) ? null : Path.Combine(localApp, @"Google\Chrome\Application\chrome.exe"),
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe"
            };

            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }
            return null;
        }

        private static bool OpenAppWindow(string url, string dataDir)
        {
            string browser = FindBrowser(dataDir);
            if (!string.IsNullOrEmpty(browser))
            {
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = string.Format(
                            "--app={0} --window-size=1180,780 --no-first-run --no-default-browser-check",
                            url),
                        UseShellExecute = false
                    };
                    Process.Start(psi);
                    return true;
                }
                catch { }
            }

            OpenDefaultBrowser(url);
            return false;
        }

        private static void OpenDefaultBrowser(string url)
        {
            Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }

        private static bool TryReopenExistingInstance(string dataDir)
        {
            try
            {
                string instFile = Path.Combine(dataDir, ".tmp", "ui-instance.json");
                if (!File.Exists(instFile)) return false;
                string raw = File.ReadAllText(instFile, Encoding.UTF8);
                string url = ExtractJsonString(raw, "url");
                int pid = ExtractJsonInt(raw, "pid");
                if (string.IsNullOrEmpty(url) || pid <= 0) return false;
                Process p = Process.GetProcessById(pid);
                if (p == null || p.HasExited) return false;
                OpenAppWindow(url, dataDir);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static void ShowError(string message)
        {
            MessageBox.Show(message, "nbt-Course", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }

        [STAThread]
        static int Main()
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            string mutexName = @"Local\JWXT_Grabber_" + ComputeDirHash(exeDir);

            bool createdNew;
            using (var mutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    if (!TryReopenExistingInstance(exeDir))
                    {
                        MessageBox.Show(
                            "程序已在运行中。若窗口未弹出，请检查任务栏或稍候重试。",
                            "nbt-Course",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information);
                    }
                    return 0;
                }

                string nodeExe = Path.Combine(exeDir, "resources", "runtime", "node.exe");
                string appDir = Path.Combine(exeDir, "resources", "app");
                string grabJs = Path.Combine(appDir, "grab.js");

                if (!File.Exists(grabJs))
                {
                    appDir = exeDir;
                    grabJs = Path.Combine(exeDir, "grab.js");
                    nodeExe = Path.Combine(exeDir, "runtime", "node.exe");
                }

                if (!File.Exists(grabJs))
                {
                    ShowError("找不到程序核心文件（resources\\app\\grab.js），请确认已完整解压压缩包后再运行。");
                    return 1;
                }

                if (!File.Exists(nodeExe))
                {
                    nodeExe = "node.exe";
                }

                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "\"" + grabJs + "\" ui --launcher",
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                psi.EnvironmentVariables["JWXT_DATA_DIR"] = exeDir;

                var readyEvent = new ManualResetEventSlim(false);
                var connectedEvent = new ManualResetEventSlim(false);
                var errLines = new StringBuilder();
                string launchUrl = null;

                Process nodeProc = null;
                try
                {
                    nodeProc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                    nodeProc.OutputDataReceived += (sender, e) =>
                    {
                        if (string.IsNullOrEmpty(e.Data)) return;
                        if (e.Data.StartsWith("JWXT_UI_READY ", StringComparison.Ordinal))
                        {
                            string json = e.Data.Substring("JWXT_UI_READY ".Length).Trim();
                            string url = ExtractJsonString(json, "url");
                            if (!string.IsNullOrEmpty(url))
                            {
                                launchUrl = url;
                                readyEvent.Set();
                            }
                        }
                        else if (e.Data.Trim() == "JWXT_UI_CONNECTED")
                        {
                            connectedEvent.Set();
                        }
                    };
                    nodeProc.ErrorDataReceived += (sender, e) =>
                    {
                        if (!string.IsNullOrEmpty(e.Data) && errLines.Length < 2000)
                        {
                            errLines.AppendLine(e.Data);
                        }
                    };
                    nodeProc.Exited += (sender, e) =>
                    {
                        readyEvent.Set();
                        connectedEvent.Set();
                    };

                    if (!nodeProc.Start())
                    {
                        ShowError("无法启动本地运行环境。");
                        return 1;
                    }
                    nodeProc.BeginOutputReadLine();
                    nodeProc.BeginErrorReadLine();

                    if (!readyEvent.Wait(TimeSpan.FromSeconds(15)) || string.IsNullOrEmpty(launchUrl))
                    {
                        string detail = errLines.ToString().Trim();
                        try { if (!nodeProc.HasExited) nodeProc.Kill(); } catch { }
                        ShowError("启动本地界面服务超时或失败。\n\n" + (string.IsNullOrEmpty(detail) ? "请确认未缺少 resources 文件夹，且未被安全软件拦截。" : detail));
                        return 1;
                    }

                    bool usedAppMode = OpenAppWindow(launchUrl, exeDir);
                    if (usedAppMode && !connectedEvent.Wait(TimeSpan.FromSeconds(5)) && !nodeProc.HasExited)
                    {
                        try { OpenDefaultBrowser(launchUrl); } catch { }
                    }
                    if (!connectedEvent.Wait(TimeSpan.FromSeconds(5)) && !nodeProc.HasExited)
                    {
                        try { Clipboard.SetText(launchUrl); } catch { }
                        MessageBox.Show(
                            "本地服务已启动，但未能自动拉起浏览器窗口（常见原因：当前目录处于低完整性沙箱权限，或被安全软件拦截）。\n\n" +
                            "界面地址已自动复制到剪贴板，你可直接粘贴到 Chrome / Edge 地址栏打开，或将整个文件夹移动到桌面/普通目录后双击运行：\n\n" +
                            launchUrl,
                            "nbt-Course",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Warning);
                    }

                    nodeProc.WaitForExit();
                    return nodeProc.ExitCode;
                }
                catch (Exception ex)
                {
                    try { if (nodeProc != null && !nodeProc.HasExited) nodeProc.Kill(); } catch { }
                    ShowError("启动失败：" + ex.Message);
                    return 1;
                }
            }
        }
    }
}
