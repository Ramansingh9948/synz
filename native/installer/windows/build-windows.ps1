# native/installer/windows/build-windows.ps1 — SYNZ-<version>-<arch>-setup.exe.
#
#   pwsh build-windows.ps1 -Bundle <bundle-dir> -Out <outdir> [-Arch x64|arm64]
#
# Needs Node.js + npm (to stage the CLI) and Inno Setup 6 (iscc.exe).
# Signing: set TNC_SIGNTOOL_CERT (a .pfx path) and TNC_SIGNTOOL_PASSWORD to sign the setup with signtool.

param(
  [Parameter(Mandatory = $true)][string]$Bundle,
  [Parameter(Mandatory = $true)][string]$Out,
  [ValidateSet('x64', 'arm64')][string]$Arch = 'x64'
)
$ErrorActionPreference = 'Stop'

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Resolve-Path (Join-Path $Here '..\..\..')
$Stage = Join-Path $Here 'stage'
$Bundle = Resolve-Path $Bundle
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$Out = Resolve-Path $Out
$Version = (node -p "require('$($Root -replace '\\','/')/package.json').version").Trim()
if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path "$Stage\node", "$Stage\cli", "$Stage\runtime", "$Stage\bin" | Out-Null

# Node.js, sha256-checked against node.lock
$line = (Get-Content (Join-Path $Root 'native\installer\node.lock') | Where-Object { $_ -match "^win-$Arch\s" })
if (-not $line) { throw "node.lock has no win-$Arch" }
$parts = $line -split '\s+'
$zip = Join-Path $env:TEMP (Split-Path -Leaf $parts[2])
if (-not (Test-Path $zip) -or (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower() -ne $parts[1]) {
  Invoke-WebRequest -Uri $parts[2] -OutFile $zip
}
if ((Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower() -ne $parts[1]) { throw "sha256 mismatch: $zip" }
$nodeTmp = Join-Path $env:TEMP "tnc-node-$Arch"
if (Test-Path $nodeTmp) { Remove-Item -Recurse -Force $nodeTmp }
Expand-Archive -Path $zip -DestinationPath $nodeTmp
$nodeDir = Get-ChildItem $nodeTmp | Select-Object -First 1
Copy-Item "$($nodeDir.FullName)\node.exe", "$($nodeDir.FullName)\LICENSE" "$Stage\node\"

# synz: built dist/ + production dependencies
Push-Location $Root
npm run build | Out-Null
$packDir = Join-Path $env:TEMP 'tnc-pack'
if (Test-Path $packDir) { Remove-Item -Recurse -Force $packDir }
New-Item -ItemType Directory -Path $packDir | Out-Null
npm pack --pack-destination $packDir | Out-Null
Pop-Location
$tgz = Get-ChildItem "$packDir\thinkncollab-shell-*.tgz" | Select-Object -First 1
tar -xzf $tgz.FullName -C $packDir
Push-Location "$packDir\package"
npm install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund | Out-Null
Pop-Location
Copy-Item -Recurse "$packDir\package\dist\*" "$Stage\cli\"
Copy-Item -Recurse "$packDir\package\node_modules" "$Stage\cli\node_modules"
Copy-Item "$packDir\package\package.json" "$Stage\cli\"

# runtime: the WSL distro for this CPU, with a manifest of just that file
$wsl = if ($Arch -eq 'arm64') { 'tnc-dock-wsl-aarch64.tar.gz' } else { 'tnc-dock-wsl-x86_64.tar.gz' }
Copy-Item (Join-Path $Bundle $wsl) "$Stage\runtime\"
$m = Get-Content (Join-Path $Bundle 'manifest.json') -Raw | ConvertFrom-Json
$files = @{}; $files[$wsl] = $m.files.$wsl
# UTF-8 without a BOM (JSON.parse rejects one; Windows PowerShell's -Encoding utf8 writes it)
[IO.File]::WriteAllText("$Stage\runtime\manifest.json", (@{ version = $m.version; files = $files } | ConvertTo-Json -Depth 5))

Set-Content -Encoding ascii "$Stage\bin\synz.cmd" "@echo off`r`n`"%~dp0..\node\node.exe`" `"%~dp0..\cli\bin\synz.js`" %*"
Copy-Item "$Stage\bin\synz.cmd" "$Stage\bin\tnc.cmd"

$iscc = (Get-Command iscc.exe -ErrorAction SilentlyContinue).Source
if (-not $iscc) { $iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe" }
& $iscc "/DAppVersion=$Version" "/DArch=$Arch" "/O$Out" (Join-Path $Here 'thinknsh.iss')
if ($LASTEXITCODE -ne 0) { throw "iscc failed" }
$setup = Join-Path $Out "SYNZ-$Version-$Arch-setup.exe"
if ($env:TNC_SIGNTOOL_CERT) {
  signtool sign /f $env:TNC_SIGNTOOL_CERT /p $env:TNC_SIGNTOOL_PASSWORD /tr http://timestamp.digicert.com /td sha256 /fd sha256 $setup
}
Write-Host "✓ $setup"
