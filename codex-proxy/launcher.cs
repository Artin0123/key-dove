// codex-proxy 隱形啟動器（~4.5 KB exe）：以 CreateNoWindow 無黑窗啟動 python.exe 執行 main.py 後立刻結束。
// 編譯：build_launcher.cmd（使用 .NET Framework 內建 csc.exe，免安裝任何東西）
using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

static class Launch {
    static void Main() {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string entry = Path.Combine(dir, "main.py");
        try {
            Process.Start(new ProcessStartInfo {
                FileName = "python.exe",
                Arguments = "\"" + entry + "\"",
                WorkingDirectory = dir,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
        } catch (Exception ex) {
            MessageBox.Show(
                "無法啟動 python.exe，請確認已安裝 Python 3 並加入 PATH。\n\n詳細錯誤：" + ex.Message,
                "codex-proxy");
        }
    }
}
