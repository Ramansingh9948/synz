# native/tnc-tray/tray.ps1 — the thinknsh notification-area (tray) icon on Windows.
#
# Same design as the macOS app: runs `thinknsh dock tray` (src/dock/tray/agent.js)
# and draws the menu it sends, one JSON object per line; clicks go back as
# {"click": ID}. Installed and started by `thinknsh dock app install`.
#
#   powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File tray.ps1 -Node <node.exe> -Cli <thinknsh.js>
#   powershell -File tray.ps1 -CompileOnly      compile the C# part and exit (CI)

param(
  [string]$Node,
  [string]$Cli,
  [switch]$CompileOnly
)

$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class TncTray {
  static Process agent;
  static NotifyIcon icon;
  static readonly ConcurrentQueue<string> lines = new ConcurrentQueue<string>();
  static readonly JavaScriptSerializer json = new JavaScriptSerializer();

  public static void Run(string node, string cli, string dir) {
    var psi = new ProcessStartInfo(node, "\"" + cli + "\" dock tray");
    psi.UseShellExecute = false;
    psi.RedirectStandardInput = true;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    psi.CreateNoWindow = true;
    psi.StandardOutputEncoding = System.Text.Encoding.UTF8;   // menu labels are UTF-8 (●, …)
    psi.EnvironmentVariables["FORCE_COLOR"] = "0";
    agent = Process.Start(psi);
    var reader = new Thread(() => {
      string l;
      while ((l = agent.StandardOutput.ReadLine()) != null) lines.Enqueue(l);
      lines.Enqueue("{\"exit\":true}");
    });
    reader.IsBackground = true;
    reader.Start();
    var errors = new Thread(() => { agent.StandardError.ReadToEnd(); });
    errors.IsBackground = true;
    errors.Start();

    icon = new NotifyIcon();
    var ico = System.IO.Path.Combine(dir ?? "", "tnc.ico");          // the TNC icon, next to this script
    icon.Icon = System.IO.File.Exists(ico) ? new Icon(ico) : SystemIcons.Application;
    icon.Text = "thinknsh dock";
    icon.Visible = true;
    icon.ContextMenuStrip = new ContextMenuStrip();
    icon.ContextMenuStrip.Items.Add(new ToolStripMenuItem("Starting...") { Enabled = false });
    icon.ContextMenuStrip.Opening += (s, e) => Send("{\"refresh\":true}");
    icon.MouseClick += (s, e) => {
      if (e.Button != MouseButtons.Left) return;
      var show = typeof(NotifyIcon).GetMethod("ShowContextMenu", BindingFlags.Instance | BindingFlags.NonPublic);
      if (show != null) show.Invoke(icon, null);
    };

    var timer = new System.Windows.Forms.Timer();
    timer.Interval = 150;
    timer.Tick += (s, e) => Drain();
    timer.Start();
    Application.Run();
    icon.Visible = false;
    try { if (!agent.HasExited) agent.Kill(); } catch (Exception) { }
  }

  static void Send(string line) {
    try { agent.StandardInput.WriteLine(line); agent.StandardInput.Flush(); } catch (Exception) { }
  }

  static void Drain() {
    string l;
    while (lines.TryDequeue(out l)) {
      Dictionary<string, object> m;
      try { m = json.Deserialize<Dictionary<string, object>>(l); } catch (Exception) { continue; }
      if (m == null) continue;
      if (m.ContainsKey("notify")) icon.ShowBalloonTip(5000, "thinknsh dock", Convert.ToString(m["notify"]), ToolTipIcon.Info);
      if (m.ContainsKey("menu")) Render(m["menu"] as IDictionary<string, object>);
      if (m.ContainsKey("exit")) { Application.Exit(); return; }
    }
  }

  static void Render(IDictionary<string, object> menu) {
    if (menu == null) return;
    var strip = icon.ContextMenuStrip;
    strip.Items.Clear();
    Fill(strip.Items, menu["items"] as IEnumerable);
    string status = Convert.ToString(menu["status"]);
    string title = menu.ContainsKey("title") ? Convert.ToString(menu["title"]) : "";
    string text = "thinknsh dock: " + status + (title.Length > 0 ? " (" + title + " running)" : "");
    icon.Text = text.Length > 63 ? text.Substring(0, 63) : text;
  }

  static void Fill(ToolStripItemCollection items, IEnumerable list) {
    if (list == null) return;
    foreach (object o in list) {
      var it = o as IDictionary<string, object>;
      if (it == null) continue;
      if (it.ContainsKey("separator")) { items.Add(new ToolStripSeparator()); continue; }
      var mi = new ToolStripMenuItem(Convert.ToString(it["label"]));
      if (it.ContainsKey("enabled") && !Convert.ToBoolean(it["enabled"])) mi.Enabled = false;
      if (it.ContainsKey("checked") && Convert.ToBoolean(it["checked"])) mi.Checked = true;
      if (it.ContainsKey("items")) {
        Fill(mi.DropDownItems, it["items"] as IEnumerable);
      } else {
        string id = Convert.ToString(it["id"]);
        string confirm = it.ContainsKey("confirm") ? Convert.ToString(it["confirm"]) : null;
        mi.Click += (s, e) => {
          if (confirm != null && MessageBox.Show(confirm, "thinknsh dock", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning) != DialogResult.OK) return;
          var click = new Dictionary<string, object>();
          click["click"] = id;
          Send(json.Serialize(click));
        };
      }
      items.Add(mi);
    }
  }
}
'@

if ($CompileOnly) { Write-Output 'tray compiled'; exit 0 }
if (-not $Node -or -not $Cli) { throw 'usage: tray.ps1 -Node <node.exe> -Cli <thinknsh.js>' }
[System.Windows.Forms.Application]::EnableVisualStyles()
[TncTray]::Run($Node, $Cli, $PSScriptRoot)
