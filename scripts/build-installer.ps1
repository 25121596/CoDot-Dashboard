param(
  [switch]$CreateDesktopShortcut = $false
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$ver = (Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version
$distDir = Join-Path $repoRoot "dist"
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

$csc = Get-ChildItem "C:\Windows\Microsoft.NET\Framework64\*\csc.exe" -ErrorAction SilentlyContinue | Select-Object -Last 1
if (-not $csc) {
  $csc = Get-ChildItem "C:\Windows\Microsoft.NET\Framework\*\csc.exe" -ErrorAction SilentlyContinue | Select-Object -Last 1
}
if (-not $csc) {
  throw "Could not find csc.exe (.NET Framework compiler)."
}

# 1. Compile tray launcher CoDot.exe into staging first (won't fail if user is currently running dist\CoDot.exe)
$stage = Join-Path $distDir "codot-v$ver"
$zip = Join-Path $distDir "codot-v$ver-universal.zip"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
if (Test-Path $zip) { Remove-Item -Force $zip }
New-Item -ItemType Directory -Force -Path (Join-Path $stage "dist") | Out-Null

$iconPath = Join-Path $repoRoot "desktop\codot.ico"

$stagedTrayExe = Join-Path $stage "dist\CoDot.exe"
$traySrc = Join-Path $repoRoot "desktop\CoDotTray.cs"
if (Test-Path $iconPath) {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/win32icon:$iconPath" "/out:$stagedTrayExe" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll $traySrc
} else {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/out:$stagedTrayExe" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll $traySrc
}
if ($LASTEXITCODE -ne 0) {
  throw "Tray compilation failed with exit code $LASTEXITCODE"
}

$trayHashName = "CoDot.exe"
$trayHashFile = Join-Path $distDir "CoDot.exe"
try {
  Copy-Item -Force $stagedTrayExe $trayHashFile
} catch {
  # Do NOT hash a stale locked dist\CoDot.exe into SHA256SUMS.txt
  $fallbackTray = Join-Path $distDir "CoDot-v$ver.exe"
  Copy-Item -Force $stagedTrayExe $fallbackTray
  $trayHashName = "CoDot-v$ver.exe"
  $trayHashFile = $fallbackTray
  Write-Warning "dist\CoDot.exe is currently running and locked; wrote fresh binary to $fallbackTray and hashed it instead."
}

# 2. Build clean universal zip payload
foreach ($item in @('src','ui','desktop','codex-plugin','scripts','docs','tests','CHARTER.md','README.md','LICENSE','package.json','.gitignore','.gitattributes')) {
  $srcPath = Join-Path $repoRoot $item
  if (Test-Path $srcPath) { Copy-Item -Recurse -Force $srcPath $stage }
}
New-Item -ItemType Directory -Force -Path (Join-Path $stage '.github') | Out-Null
if (Test-Path (Join-Path $repoRoot '.github\workflows')) {
  Copy-Item -Recurse -Force (Join-Path $repoRoot '.github\workflows') (Join-Path $stage '.github\workflows')
}

Compress-Archive -Path $stage -DestinationPath $zip -Force
Remove-Item -Recurse -Force $stage

# 3. Compile self-contained one-click Windows installer CoDot-Setup-v<ver>.exe
$installerSrc = Join-Path $repoRoot "desktop\CoDotInstaller.cs"
$installerSrcTemp = Join-Path $distDir "CoDotInstaller.generated.cs"
$installerExe = Join-Path $distDir "CoDot-Setup-v$ver.exe"

# Inject current package.json version into installer source via regex (never hardcode "0.2.0")
$rawInstaller = Get-Content -Raw -Encoding UTF8 $installerSrc
$pattern = 'private const string Version = "[^"]*";'
if ($rawInstaller -notmatch $pattern) {
  throw "Could not locate Version constant in desktop\CoDotInstaller.cs"
}
$patchedInstaller = [regex]::Replace($rawInstaller, $pattern, "private const string Version = `"$ver`";", 1)
Set-Content -Path $installerSrcTemp -Value $patchedInstaller -Encoding UTF8

if (Test-Path $iconPath) {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/win32icon:$iconPath" "/out:$installerExe" "/resource:$zip,codot-payload.zip" /r:System.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:Microsoft.CSharp.dll $installerSrcTemp
} else {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/out:$installerExe" "/resource:$zip,codot-payload.zip" /r:System.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:Microsoft.CSharp.dll $installerSrcTemp
}

if ($LASTEXITCODE -ne 0) {
  throw "Installer compilation failed with exit code $LASTEXITCODE"
}
Remove-Item -Force $installerSrcTemp -ErrorAction SilentlyContinue

# 4. Write SHA256SUMS.txt strictly matching freshly built artifacts
$lines = @()
foreach ($entry in @(
  @{ Name = "CoDot-Setup-v$ver.exe"; Path = $installerExe },
  @{ Name = "codot-v$ver-universal.zip"; Path = $zip },
  @{ Name = $trayHashName; Path = $trayHashFile }
)) {
  if (Test-Path $entry.Path) {
    $h = (Get-FileHash $entry.Path -Algorithm SHA256).Hash.ToLower()
    $lines += "$h  $($entry.Name)"
  }
}
$sumPath = Join-Path $distDir "SHA256SUMS.txt"
Set-Content -Path $sumPath -Value ($lines -join "`n") -Encoding ASCII

Write-Host ""
Write-Host "Release artifacts built:"
Get-Item $installerExe, $zip, $trayHashFile, $sumPath |
  Select-Object Name, Length | Format-Table -AutoSize
