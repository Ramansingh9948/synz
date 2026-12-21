/*
  src/dock/image/keychain.js — registry passwords in the system's credential store.

    macOS    login Keychain, generic password "synz-dock" / <registry host>  (security)
    Windows  Credential Manager, generic credential "synz-dock:<registry host>" (PowerShell + CredWrite)
    Linux    Secret Service (GNOME Keyring, KWallet) through secret-tool, when a session bus exists

  Secrets never go on a command line: they are passed on stdin (hex-encoded for
  `security -i`), so other users cannot read them from the process list.
  Every backend answers available() first; AuthStore falls back to auth.json
  (mode 0600) when none is usable, or when credentialStore is "file".
*/

'use strict';

const { spawnSync } = require('child_process');

const SERVICE = 'synz-dock';

function sh(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 15000, windowsHide: true });
  return { ok: r.status === 0, stdout: r.stdout || '', stderr: r.stderr || '', missing: r.error?.code === 'ENOENT' };
}

const macos = {
  name: 'macOS Keychain',
  available() { return process.platform === 'darwin' && sh('/usr/bin/security', ['list-keychains']).ok; },
  set(host, secret) {
    const hex = Buffer.from(secret, 'utf8').toString('hex');
    const q = s => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
    const r = sh('/usr/bin/security', ['-i'], `add-generic-password -U -s ${q(SERVICE)} -a ${q(host)} -l ${q(`${SERVICE} ${host}`)} -X ${hex}\n`);
    if (!r.ok || /error/i.test(r.stderr)) throw new Error(`keychain: ${r.stderr.trim() || 'cannot store the password'}`);
  },
  get(host) {
    const r = sh('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', host, '-w']);
    return r.ok ? r.stdout.replace(/\n$/, '') : null;
  },
  remove(host) { sh('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', host]); },
};

// Windows: CredRead/CredWrite/CredDelete through a small C# shim compiled by PowerShell; the request arrives as JSON on stdin.
const WIN_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class TncCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWrite(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredRead(string target, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr c);
  public static void Set(string target, string user, string secret) {
    byte[] b = Encoding.UTF8.GetBytes(secret);
    var c = new CREDENTIAL { Type = 1, TargetName = target, UserName = user, Persist = 2, CredentialBlobSize = b.Length, CredentialBlob = Marshal.AllocHGlobal(b.Length) };
    Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
    try { if (!CredWrite(ref c, 0)) throw new Exception("CredWrite failed: " + Marshal.GetLastWin32Error()); } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static string Get(string target) {
    IntPtr p; if (!CredRead(target, 1, 0, out p)) return null;
    try { var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, b.Length); return Encoding.UTF8.GetString(b); } finally { CredFree(p); }
  }
  public static void Delete(string target) { CredDelete(target, 1, 0); }
}
'@
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
switch ($req.op) {
  'set' { [TncCred]::Set($req.target, $req.user, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.secret))) }
  'get' { $v = [TncCred]::Get($req.target); if ($null -ne $v) { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))) } else { exit 3 } }
  'delete' { [TncCred]::Delete($req.target) }
  'ping' { [Console]::Out.Write('ok') }
}`;

// The script goes as -EncodedCommand (UTF-16LE base64: no quoting on the command line); secrets travel base64 on stdin/stdout.
const WIN_ENCODED = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
function powershell(req) {
  return sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WIN_ENCODED], JSON.stringify(req));
}

const windows = {
  name: 'Windows Credential Manager',
  available() { return process.platform === 'win32' && powershell({ op: 'ping' }).stdout === 'ok'; },
  set(host, secret, user = '') {
    const r = powershell({ op: 'set', target: `${SERVICE}:${host}`, user, secret: Buffer.from(secret, 'utf8').toString('base64') });
    if (!r.ok) throw new Error(`credential manager: ${r.stderr.trim() || 'cannot store the password'}`);
  },
  get(host) { const r = powershell({ op: 'get', target: `${SERVICE}:${host}` }); return r.ok ? Buffer.from(r.stdout.trim(), 'base64').toString('utf8') : null; },
  remove(host) { powershell({ op: 'delete', target: `${SERVICE}:${host}` }); },
};

const linux = {
  name: 'Secret Service (secret-tool)',
  available() {
    if (process.platform !== 'linux' || !process.env.DBUS_SESSION_BUS_ADDRESS) return false;
    // the tool must exist and the Secret Service must answer (a session bus without a keyring daemon does not)
    const r = sh('secret-tool', ['search', 'service', SERVICE]);
    return !r.missing && !/error|cannot|failed/i.test(r.stderr);
  },
  set(host, secret) {
    const r = sh('secret-tool', ['store', '--label', `${SERVICE} ${host}`, 'service', SERVICE, 'registry', host], secret);
    if (!r.ok) throw new Error(`secret-tool: ${r.stderr.trim() || 'cannot store the password'}`);
  },
  get(host) { const r = sh('secret-tool', ['lookup', 'service', SERVICE, 'registry', host]); return r.ok ? r.stdout : null; },
  remove(host) { sh('secret-tool', ['clear', 'service', SERVICE, 'registry', host]); },
};

const BACKENDS = { darwin: macos, win32: windows, linux };
let cached;

/*
  The usable backend for this machine, or null (checked once per process).
  Keychain entries are per user, not per dock home: a dock with another home
  (TNC_DOCK_HOME, as tests and side-by-side daemons use) keeps its logins in
  its own auth.json unless TNC_DOCK_KEYCHAIN=on.
*/
function backend() {
  const env = process.env.SYNZ_KEYCHAIN || process.env.SYNZ_DOCK_KEYCHAIN || process.env.TNC_DOCK_KEYCHAIN;
  const envHome = process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME;
  if (env === 'off') return null;
  if (env !== 'on' && envHome && require('path').resolve(envHome) !== require('path').join(require('os').homedir(), '.synz', 'engine')) return null;
  if (cached === undefined) {
    const b = BACKENDS[process.platform];
    try { cached = b && b.available() ? b : null; } catch (_) { cached = null; }
  }
  return cached;
}

function describe() {
  const b = backend();
  return b ? b.name : 'auth.json (no system keychain available)';
}

module.exports = { backend, describe, SERVICE, _backends: { macos, windows, linux }, _reset: () => { cached = undefined; } };
