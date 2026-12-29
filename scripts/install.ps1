param(
  [string]$Repo = "25121596/CoDot-Dashboard",
  [string]$InstallDir = "$env:LOCALAPPDATA\Programs\codot"
)

$ErrorActionPreference = "Stop"

if (-not $Repo) {
  throw "Usage: .\install.ps1 -Repo <owner/repo>  (or set `$Repo inside your release script)"
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js >= 22.13 is required. Install Node.js 24 LTS first: https://nodejs.org/"
}
$nodeVer = (& node -v).Trim()
if ($nodeVer -notmatch '^v(\d+)\.(\d+)' -or ([int]$Matches[1] -lt 22) -or (([int]$Matches[1] -eq 22) -and ([int]$Matches[2] -lt 13))) {
  throw "Node.js >= 22.13 is required (detected $nodeVer). Install Node.js 24 LTS: https://nodejs.org/"
}

& node --no-warnings -e "try{require('node:sqlite')}catch{process.exit(1)}"
if ($LASTEXITCODE -ne 0) {
  throw "CoDot requires a Node.js runtime with node:sqlite enabled. Check NODE_OPTIONS and the active Node.js installation."
}

$release = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest"
$asset = $release.assets | Where-Object { $_.name -like "*universal.zip" } | Select-Object -First 1
if (-not $asset) {
  throw "Could not find universal.zip asset in latest release of $Repo."
}
$sumAsset = $release.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1

$tmp = Join-Path $env:TEMP "codot-install-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  $zipPath = Join-Path $tmp $asset.name
  Write-Host "Downloading $($asset.name)..."
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath

  if ($sumAsset) {
    $sumText = (Invoke-WebRequest -Uri $sumAsset.browser_download_url -UseBasicParsing).Content
    $line = ($sumText -split "\r?\n") | Where-Object { $_.Trim().EndsWith($asset.name) } | Select-Object -First 1
    if (-not $line) {
      throw "SHA256SUMS.txt does not contain an entry for $($asset.name)."
    }
    $expected = ($line.Trim() -split "\s+")[0].ToLower()
    $actual = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLower()
    if ($expected -ne $actual) {
      throw "SHA-256 verification failed for $($asset.name) (expected $expected, got $actual)."
    }
    Write-Host "SHA-256 verified."
  } else {
    Write-Warning "Release does not include SHA256SUMS.txt; proceeding without checksum verification."
  }

  $extractDir = Join-Path $tmp "extract"
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
  $extracted = Get-ChildItem -Path $extractDir -Directory | Where-Object { $_.Name -like "codot-*" } | Select-Object -First 1
  if (-not $extracted) {
    if (Test-Path (Join-Path $extractDir "package.json")) {
      $extracted = Get-Item $extractDir
    } else {
      throw "Invalid archive layout: package.json not found."
    }
  }

  # Stop running tray & serve daemon from InstallDir before updating (never wipe InstallDir blindly)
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

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Copy-Item -Recurse -Force (Join-Path $extracted.FullName "*") $InstallDir

  $binDir = Join-Path $InstallDir "bin"
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  Set-Content -Path (Join-Path $binDir "codot.cmd") -Value "@echo off`r`nnode `"$InstallDir\src\cli.mjs`" %*`r`n" -Encoding ASCII

  # Add binDir to User PATH while preserving REG_EXPAND_SZ
  $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  if ($envKey) {
    $rawPath = [string]($envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames))
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    try { if ($envKey.GetValue("Path") -ne $null) { $kind = $envKey.GetValueKind("Path") } } catch {}
    $normBin = $binDir.TrimEnd('\')
    $hasBin = $false
    foreach ($seg in $rawPath.Split(';')) {
      $exp = [Environment]::ExpandEnvironmentVariables($seg.Trim()).TrimEnd('\')
      if ($exp -ieq $normBin) { $hasBin = $true; break }
    }
    if (-not $hasBin) {
      $nextPath = if ([string]::IsNullOrEmpty($rawPath)) { $binDir } else { $rawPath.TrimEnd(';') + ";" + $binDir }
      $envKey.SetValue("Path", $nextPath, $kind)
      Write-Host "Added $binDir to User PATH. Restart your terminal to use 'codot'."
    }
    $envKey.Close()
  }

  # Use prebuilt dist\CoDot.exe if shipped; only compile fallback if missing
  $trayExe = Join-Path $InstallDir "dist\CoDot.exe"
  if (-not (Test-Path $trayExe)) {
    $buildDesktop = Join-Path $InstallDir "scripts\build-desktop.ps1"
    if (Test-Path $buildDesktop) {
      & $buildDesktop -CreateShortcut
    }
  } else {
    $shell = New-Object -ComObject WScript.Shell
    $iconPath = Join-Path $InstallDir "desktop\codot.ico"
    foreach ($lnkPath in @(
      (Join-Path ([Environment]::GetFolderPath("Desktop")) "CoDot Dashboard.lnk"),
      (Join-Path ([Environment]::GetFolderPath("StartMenu")) "Programs\CoDot Dashboard.lnk")
    )) {
      $sc = $shell.CreateShortcut($lnkPath)
      $sc.TargetPath = $trayExe
      $sc.WorkingDirectory = $InstallDir
      $sc.Description = "CoDot Dashboard - Local Relay & Monitor"
      $sc.IconLocation = if (Test-Path $iconPath) { "$iconPath,0" } else { "$trayExe,0" }
      $sc.Save()
    }
  }

  # Register Add/Remove Programs uninstaller
  $ver = (Get-Content (Join-Path $InstallDir "package.json") -Raw | ConvertFrom-Json).version
  $uninstallScript = Join-Path $InstallDir "scripts\uninstall.ps1"
  if (Test-Path $uninstallScript) {
    $unKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\CoDot"
    New-Item -Path $unKey -Force | Out-Null
    $iconPath = Join-Path $InstallDir "desktop\codot.ico"
    Set-ItemProperty -Path $unKey -Name "DisplayName" -Value "CoDot Dashboard"
    Set-ItemProperty -Path $unKey -Name "DisplayVersion" -Value $ver
    Set-ItemProperty -Path $unKey -Name "Publisher" -Value "CoDot Contributors"
    Set-ItemProperty -Path $unKey -Name "InstallLocation" -Value $InstallDir
    Set-ItemProperty -Path $unKey -Name "DisplayIcon" -Value $(if (Test-Path $iconPath) { $iconPath } else { $trayExe })
    Set-ItemProperty -Path $unKey -Name "UninstallString" -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$uninstallScript`" -InstallDir `"$InstallDir`""
    Set-ItemProperty -Path $unKey -Name "NoModify" -Value 1 -Type DWord
    Set-ItemProperty -Path $unKey -Name "NoRepair" -Value 1 -Type DWord
  }

  # Auto-configure Codex MCP safely (never overwrites existing manual [mcp_servers.codot])
  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
  [IO.File]::WriteAllText((Join-Path $InstallDir "node-path.txt"), $nodePath)
  & $nodePath (Join-Path $InstallDir "src\cli.mjs") mcp-install
  if ($LASTEXITCODE -ne 0) { throw "MCP setup failed. Open Quick Start to check the configuration." }

  $pluginScript = Join-Path $InstallDir "scripts\install-codex-plugin.ps1"
  if (Test-Path $pluginScript) {
    & $pluginScript
  }

  Write-Host "CoDot Dashboard installed to $InstallDir"
  Write-Host "Launch from Desktop shortcut 'CoDot Dashboard' or run: codot"
} finally {
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
}
