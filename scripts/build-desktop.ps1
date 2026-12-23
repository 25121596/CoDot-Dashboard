param(
  [switch]$CreateShortcut = $true
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$distDir = Join-Path $repoRoot "dist"
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

$csc = Get-ChildItem "C:\Windows\Microsoft.NET\Framework64\*\csc.exe" -ErrorAction SilentlyContinue | Select-Object -Last 1
if (-not $csc) {
  $csc = Get-ChildItem "C:\Windows\Microsoft.NET\Framework\*\csc.exe" -ErrorAction SilentlyContinue | Select-Object -Last 1
}
if (-not $csc) {
  throw "Could not find csc.exe (.NET Framework compiler)."
}

$src = Join-Path $repoRoot "desktop\CoDotTray.cs"
$iconPath = Join-Path $repoRoot "desktop\codot.ico"
$outExe = Join-Path $distDir "CoDot.exe"

Write-Host "Compiling $outExe ..."
if (Test-Path $iconPath) {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/win32icon:$iconPath" "/out:$outExe" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll $src
} else {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/out:$outExe" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll $src
}

if ($LASTEXITCODE -ne 0) {
  throw "Compilation failed with exit code $LASTEXITCODE"
}

Write-Host "Built: $outExe"

if ($CreateShortcut) {
  $desktop = [Environment]::GetFolderPath("Desktop")
  $shortcutPath = Join-Path $desktop "CoDot Dashboard.lnk"
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $outExe
  $shortcut.WorkingDirectory = $repoRoot
  $shortcut.Description = "CoDot Dashboard - Local Multi-Agent Relay"
  $shortcut.IconLocation = if (Test-Path $iconPath) { "$iconPath,0" } else { "$outExe,0" }
  $shortcut.Save()
  Write-Host "Desktop shortcut created: $shortcutPath"
}
