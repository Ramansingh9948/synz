; native/installer/windows/thinknsh.iss — the Windows installer (Inno Setup 6).
;
; Built by build-windows.ps1, which stages node\, cli\, runtime\ and tray\ next
; to this file and passes /DAppVersion and /DArch (x64 or arm64). Installs per
; user (no admin needed, except for WSL itself), puts synz on PATH, sets up
; the WSL2 runtime, turns on auto-start and opens the tray app.
;
; Without WSL2 it offers to install it: Windows asks for administrator rights
; once (wsl --install --no-distribution), the rest is installed, and the WSL
; part (dock setup, tray app, auto-start) finishes by itself at the first
; login after the restart (bin\finish-setup.cmd, from RunOnce).

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Arch
  #define Arch "x64"
#endif

[Setup]
AppId={{6F1C2E8A-3B7D-4E59-9C1A-5E0D0C0C0001}
AppName=SYNZ
AppVersion={#AppVersion}
AppPublisher=SYNZ Systems Inc.
AppPublisherURL=https://thinkncollab.com/dock
DefaultDirName={localappdata}\Programs\SYNZ
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputBaseFilename=SYNZ-{#AppVersion}-{#Arch}-setup
Compression=lzma2
SolidCompression=yes
ChangesEnvironment=yes
ArchitecturesAllowed={#Arch}
ArchitecturesInstallIn64BitMode={#Arch}
WizardStyle=modern
LicenseFile=..\..\..\LICENSE
UninstallDisplayName=SYNZ (dock container engine)
SetupIconFile=..\..\brand\tnc.ico
UninstallDisplayIcon={app}\tnc.ico

[Files]
Source: "stage\node\*"; DestDir: "{app}\node"; Flags: recursesubdirs ignoreversion
Source: "stage\cli\*"; DestDir: "{app}\cli"; Flags: recursesubdirs ignoreversion
Source: "stage\runtime\*"; DestDir: "{app}\runtime"; Flags: recursesubdirs ignoreversion
Source: "stage\bin\*"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "..\..\brand\tnc.ico"; DestDir: "{app}"; Flags: ignoreversion

[Registry]
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: NeedsAddPath(ExpandConstant('{app}\bin'))
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\RunOnce"; ValueType: string; ValueName: "ThinknshFinishSetup"; ValueData: """{app}\bin\finish-setup.cmd"""; Flags: uninsdeletevalue; Check: WslWasInstalled

[Run]
Filename: "{app}\bin\synz.cmd"; Parameters: "dock stop"; Flags: runhidden waituntilterminated; StatusMsg: "Stopping an earlier dock..."
; with WSL2 just installed these wait for the restart: finish-setup.cmd runs them then
Filename: "{app}\bin\synz.cmd"; Parameters: "dock setup --from ""{app}\runtime"""; Flags: runhidden waituntilterminated; StatusMsg: "Setting up the Linux runtime (WSL2)..."; Check: WslUsableNow
Filename: "{app}\bin\synz.cmd"; Parameters: "dock app install"; Flags: runhidden waituntilterminated; StatusMsg: "Installing the tray app..."; Check: WslUsableNow
Filename: "{app}\bin\synz.cmd"; Parameters: "dock autostart on"; Flags: runhidden waituntilterminated; Check: WslUsableNow
Filename: "{app}\bin\synz.cmd"; Parameters: "dock start"; Flags: runhidden waituntilterminated; StatusMsg: "Starting dock..."; Check: WslUsableNow

[UninstallDelete]
Type: files; Name: "{app}\bin\finish-setup.cmd"

[UninstallRun]
Filename: "{app}\bin\synz.cmd"; Parameters: "dock autostart off"; Flags: runhidden; RunOnceId: "autostart"
Filename: "{app}\bin\synz.cmd"; Parameters: "dock app uninstall"; Flags: runhidden; RunOnceId: "app"
Filename: "{app}\bin\synz.cmd"; Parameters: "dock stop"; Flags: runhidden; RunOnceId: "stop"

[Code]
function NeedsAddPath(Dir: string): boolean;
var
  Paths: string;
begin
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', Paths) then
  begin
    Result := True;
    exit;
  end;
  Result := Pos(';' + Uppercase(Dir) + ';', ';' + Uppercase(Paths) + ';') = 0;
end;

var
  WslInstalledNow: Boolean;

function WslReady(): Boolean;
var
  Code: Integer;
begin
  Result := Exec('wsl.exe', '--status', '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

function WslWasInstalled(): Boolean;
begin
  Result := WslInstalledNow;
end;

function WslUsableNow(): Boolean;
begin
  Result := not WslInstalledNow;
end;

function ManualSteps(): String;
begin
  Result := 'Set it up yourself (about 5 minutes):' + #13#10 +
            '  1. Open PowerShell as administrator' + #13#10 +
            '      (Start, type "PowerShell", right-click, "Run as administrator")' + #13#10 +
            '  2. Run:   wsl --install --no-distribution' + #13#10 +
            '  3. Restart Windows' + #13#10 +
            '  4. Run this installer again' + #13#10#13#10 +
            'Needs Windows 10 version 2004 or newer, or Windows 11. If WSL says virtualization is off, ' +
            'turn on "Intel VT-x", "AMD-V" or "SVM" in the BIOS/UEFI settings first.';
end;

function InitializeSetup(): Boolean;
var
  Code: Integer;
begin
  Result := True;
  WslInstalledNow := False;
  if WslReady() then exit;
  if MsgBox('SYNZ runs Linux containers in WSL2, which is not ready on this PC yet.' + #13#10#13#10 +
            'Install WSL2 now? Windows asks for administrator permission once, and the PC needs a restart ' +
            'when SYNZ is installed. After the restart, SYNZ finishes setting up by itself.',
            mbConfirmation, MB_YESNO) <> IDYES then
  begin
    MsgBox(ManualSteps(), mbInformation, MB_OK);
    Result := False;
    exit;
  end;
  { 3010 and 1641: done, a restart is needed }
  if ShellExec('runas', 'wsl.exe', '--install --no-distribution', '', SW_SHOWNORMAL, ewWaitUntilTerminated, Code)
     and ((Code = 0) or (Code = 3010) or (Code = 1641)) then
    WslInstalledNow := True
  else
  begin
    MsgBox('WSL2 could not be installed from here (permission refused, or Windows reported an error).' + #13#10#13#10 + ManualSteps(), mbError, MB_OK);
    Result := False;
  end;
end;

{ The WSL part for after the restart, run once at the next login (RunOnce in [Registry]). }
procedure CurStepChanged(CurStep: TSetupStep);
var
  Cli, Script: String;
begin
  if (CurStep <> ssPostInstall) or not WslInstalledNow then exit;
  Cli := '"' + ExpandConstant('{app}\bin\synz.cmd') + '"';
  Script := '@echo off' + #13#10 +
            'title Finishing SYNZ setup' + #13#10 +
            'echo Finishing SYNZ setup (the Linux runtime in WSL2)...' + #13#10 +
            'call ' + Cli + ' dock setup --from "' + ExpandConstant('{app}\runtime') + '"' + #13#10 +
            'if errorlevel 1 (echo. & echo Setup did not finish. Run: synz dock setup & pause & exit /b 1)' + #13#10 +
            'call ' + Cli + ' dock app install' + #13#10 +
            'call ' + Cli + ' dock autostart on' + #13#10 +
            'call ' + Cli + ' dock start' + #13#10;
  SaveStringToFile(ExpandConstant('{app}\bin\finish-setup.cmd'), Script, False);
end;

function NeedRestart(): Boolean;
begin
  Result := WslInstalledNow;
end;
