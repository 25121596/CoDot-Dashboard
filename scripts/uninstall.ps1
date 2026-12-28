param(
  [string]$InstallDir = "$env:LOCALAPPDATA\Programs\codot",
  [string]$CodexHome = "",
  [switch]$RemoveData = $false,
  [switch]$Silent = $false
)

$ErrorActionPreference = "Stop"

if (-not $CodexHome) {
  $CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
}

# 1. Stop running CoDot tray & node serve daemon belonging to this installDir
Get-Process -Name "CoDot" -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq (Join-Path $InstallDir 'dist\CoDot.exe') } | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}
}

$escapedDir = [regex]::Escape((Join-Path $InstallDir 'src\cli.mjs'))
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -match ('(?:^|\s)"?' + $escapedDir + '"?\s+serve(?:\s|$)') } |
  ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }

Start-Sleep -Milliseconds 300

# 2. Remove shortcuts
$desktopLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "CoDot Dashboard.lnk"
$startMenuLnk = Join-Path ([Environment]::GetFolderPath("StartMenu")) "Programs\CoDot Dashboard.lnk"
foreach ($lnk in @($desktopLnk, $startMenuLnk)) {
  if (Test-Path $lnk) { Remove-Item -Force $lnk -ErrorAction SilentlyContinue }
}

# 3. Remove binDir from User PATH while preserving REG_EXPAND_SZ
$binDir = (Join-Path $InstallDir "bin").TrimEnd('\')
try {
  $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  if ($envKey) {
    $raw = [string]($envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames))
    if ($raw) {
      $kind = $envKey.GetValueKind("Path")
      $kept = @($raw.Split(';') | Where-Object {
        $expanded = [Environment]::ExpandEnvironmentVariables($_.Trim()).TrimEnd('\')
        $_ -ne "" -and ($expanded -ine $binDir)
      })
      $envKey.SetValue("Path", ($kept -join ';'), $kind)
    }
    $envKey.Close()
  }
} catch {}

# 4. Remove ONLY the managed CoDot MCP block from ~/.codex/config.toml (never touch manual config)
$configToml = Join-Path $CodexHome "config.toml"
if (Test-Path $configToml) {
  $text = Get-Content -Raw -Encoding UTF8 $configToml
  $startMarker = "# CODOT:MCP:START"
  $endMarker = "# CODOT:MCP:END"
  if ($text.Contains($startMarker) -and $text.Contains($endMarker)) {
    $sIdx = $text.IndexOf($startMarker)
    $eIdx = $text.IndexOf($endMarker, $sIdx)
    $after = $text.Substring($eIdx + $endMarker.Length).TrimStart("`r", "`n")
    $before = $text.Substring(0, $sIdx).TrimEnd("`r", "`n")
    $updated = if ($before -and $after) { "$before`n`n$after`n" } elseif ($before) { "$before`n" } else { $after }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($configToml, $updated, $utf8NoBom)
  }
}

# 5. Remove staged Codex plugin
$pluginDir = Join-Path $CodexHome "plugins\local\codot"
if (Test-Path $pluginDir) {
  Remove-Item -Recurse -Force $pluginDir -ErrorAction SilentlyContinue
}

# 6. Remove Uninstall registry key
$uninstKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\CoDot"
if (Test-Path $uninstKey) {
  Remove-Item -Recurse -Force $uninstKey -ErrorAction SilentlyContinue
}

# 7. Optionally remove user data directory
if ($RemoveData) {
  $dataDir = if ($env:CODOT_DATA_DIR) { $env:CODOT_DATA_DIR } else { Join-Path $env:LOCALAPPDATA "codot" }
  if (Test-Path $dataDir) {
    Remove-Item -Recurse -Force $dataDir -ErrorAction SilentlyContinue
  }
}

# 8. Schedule removal of installDir (safe even when uninstall.ps1 is running inside installDir)
if (Test-Path $InstallDir) {
  $selfDir = Split-Path -Parent $PSScriptRoot
  if ([System.IO.Path]::GetFullPath($selfDir).TrimEnd('\') -ieq [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')) {
    $cleanCmd = "ping 127.0.0.1 -n 2 > nul & rmdir /s /q `"$InstallDir`""
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c $cleanCmd" -WindowStyle Hidden
  } else {
    Remove-Item -Recurse -Force $InstallDir -ErrorAction SilentlyContinue
  }
}

if (-not $Silent) {
  Write-Host "CoDot Dashboard has been uninstalled from $InstallDir"
  if (-not $RemoveData) {
    Write-Host "User data was preserved in %LOCALAPPDATA%\codot (pass -RemoveData to delete it)."
  }
}
