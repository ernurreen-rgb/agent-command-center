$ErrorActionPreference = 'Stop'

$appDir = $PSScriptRoot
$electronExe = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
$iconPath = Join-Path $appDir 'electron\icon.ico'

if (-not (Test-Path $electronExe)) {
  throw "Electron binary not found at $electronExe"
}

$desktopDir = [Environment]::GetFolderPath('Desktop')
$startMenuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'

$targets = @(
  (Join-Path $desktopDir 'Agent Command Center.lnk'),
  (Join-Path $startMenuDir 'Agent Command Center.lnk')
)

$wsh = New-Object -ComObject WScript.Shell
foreach ($lnkPath in $targets) {
  $parent = Split-Path -Parent $lnkPath
  if (-not (Test-Path $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  $sc = $wsh.CreateShortcut($lnkPath)
  $sc.TargetPath = $electronExe
  $sc.Arguments = "`"$appDir`""
  $sc.WorkingDirectory = $appDir
  $sc.IconLocation = "$iconPath,0"
  $sc.Description = 'Agent Command Center — Claude, Codex & Antigravity Orchestrator'
  $sc.Save()
  Write-Host "CREATED SHORTCUT: $lnkPath"
}
