param(
  [string]$CodexHome = (Join-Path $env:USERPROFILE ".codex"),
  [string]$DataDir = "",
  [int]$Port = 4782
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$srcPlugin = Join-Path $repoRoot "codex-plugin"
$destPlugin = Join-Path $CodexHome "plugins\local\codot"

if (-not $DataDir) {
  if ($env:CODOT_DATA_DIR) {
    $DataDir = $env:CODOT_DATA_DIR
  } else {
    $DataDir = Join-Path $env:LOCALAPPDATA "codot"
  }
}

if (Test-Path $destPlugin) {
  Remove-Item -Recurse -Force $destPlugin
}
New-Item -ItemType Directory -Force -Path $destPlugin | Out-Null
Copy-Item -Recurse -Force (Join-Path $srcPlugin "*") $destPlugin

# Write .mcp.json as UTF-8 WITHOUT BOM (PowerShell 5.1 Set-Content -Encoding UTF8 adds a BOM that breaks JSON parsers)
$mcpPath = Join-Path $destPlugin ".mcp.json"
$escapedRoot = $repoRoot.Replace("\", "/")
$escapedData = $DataDir.Replace("\", "/")
$mcpObj = [ordered]@{
  mcpServers = [ordered]@{
    codot = [ordered]@{
      command = "node"
      args    = @("$escapedRoot/src/cli.mjs", "mcp")
      env     = [ordered]@{
        CODOT_DATA_DIR = $escapedData
        CODOT_PORT     = [string]$Port
      }
    }
  }
}
$mcpJson = ($mcpObj | ConvertTo-Json -Depth 5) + "`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($mcpPath, $mcpJson, $utf8NoBom)

$configToml = Join-Path $CodexHome "config.toml"
if ((Test-Path $configToml) -and ((Get-Content -Raw $configToml) -match '(?m)^\s*\[mcp_servers\.codot\]\s*$')) {
  Write-Host "Note: $configToml already defines [mcp_servers.codot]. Plugin staged with matching CODOT_DATA_DIR/CODOT_PORT."
}

Write-Host "CoDot Codex plugin staged at: $destPlugin"
Write-Host "MCP entry points to: $escapedRoot/src/cli.mjs (UTF-8 no BOM)"
Write-Host "Note: Existing files in $CodexHome (such as your charter) were NOT modified."
