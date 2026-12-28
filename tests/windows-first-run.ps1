# Exercise the compiled installer, its real embedded payload, private Node path and
# MCP setup without launching the tray, changing PATH permanently or registering shortcuts.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$dist = Join-Path $root 'dist'
$node = (Get-Command node.exe).Source
$installer = Join-Path $dist "CoDot-Setup-v$version.exe"
$zip = Join-Path $dist "codot-v$version-universal.zip"
$oldPath = $env:PATH
$oldHome = $env:CODEX_HOME
$oldData = $env:CODOT_DATA_DIR
$oldPort = $env:CODOT_PORT
$oldBin = $env:CODOT_NODE_BIN
$temp = Join-Path ([IO.Path]::GetTempPath()) ('codot-qa ' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $temp
try {
  $asm = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($installer))
  $stream = $asm.GetManifestResourceStream('codot-payload.zip')
  try {
    if ((Get-FileHash -InputStream $stream).Hash -ne (Get-FileHash -LiteralPath $zip).Hash) { throw 'payload mismatch' }
  } finally { $stream.Dispose() }
  Expand-Archive -LiteralPath $zip -DestinationPath $temp
  $app = Join-Path $temp "codot-v$version"
  if (Test-Path -LiteralPath (Join-Path $app 'extras')) { throw 'optional worker in main payload' }
  $type = $asm.GetType('CoDotInstaller.Program')
  $find = $type.GetMethod('FindRuntime',[Reflection.BindingFlags]'Static,NonPublic')
  $verify = $type.GetMethod('VerifyRuntime',[Reflection.BindingFlags]'Static,NonPublic')
  $cli = $type.GetMethod('RunNodeCli',[Reflection.BindingFlags]'Static,NonPublic')
  $env:CODEX_HOME = Join-Path $temp ('test ' + [char]0x9879 + [char]0x76ee)
  $env:CODOT_DATA_DIR = Join-Path $temp 'local data'
  $env:CODOT_PORT = '51347'
  $env:CODOT_NODE_BIN = $null
  if (!$find.Invoke($null,@([string]$app))) { throw 'compatible Node not found' }
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  if ($find.Invoke($null,@([string]$app))) { throw 'did not detect missing Node' }
  $private = Join-Path $app 'runtime\node.exe'
  $null = New-Item -ItemType Directory -Path (Split-Path -Parent $private)
  Copy-Item -LiteralPath $node -Destination $private
  $bad = $false
  try { $verify.Invoke($null,@([string](Join-Path $app 'README.md'),$false)) }
  catch { if ($_.Exception.GetBaseException() -is [IO.InvalidDataException]) { $bad = $true } else {throw} }
  if (!$bad) { throw 'invalid checksum accepted' }
  if ((& $private -v) -eq 'v24.18.0') {
    $verify.Invoke($null,@([string]$private, ((& $private -p process.arch) -eq 'arm64')))
  }
  if ($find.Invoke($null,@([string]$app)) -ne $private) { throw 'private Node missing' }
  [IO.File]::WriteAllText((Join-Path $app 'node-path.txt'),$private)
  $entry = Join-Path $app 'src\cli.mjs'
  if (!$cli.Invoke($null,@([string]$private,[string]$entry,'mcp-install'))) { throw 'mcp-install failed' }
  $env:PATH = $oldPath
  $toml = [IO.File]::ReadAllText((Join-Path $env:CODEX_HOME 'config.toml'))
  if (!$toml.Contains($private.Replace('\','/')) -or !$toml.Contains('51347')) { throw 'invalid MCP setup' }
  & (Join-Path $app 'scripts\install-codex-plugin.ps1')
  $plug = [IO.File]::ReadAllText((Join-Path $env:CODEX_HOME 'plugins\local\codot\.mcp.json')) | ConvertFrom-Json
  if ($plug.mcpServers.codot.command -ne $private -or $plug.mcpServers.codot.env.CODOT_PORT -ne '51347') {throw 'plugin mismatch'}
  Write-Output 'Windows first run passed'
} finally {
  $env:PATH=$oldPath
  $env:CODEX_HOME=$oldHome
  $env:CODOT_DATA_DIR=$oldData
  $env:CODOT_PORT=$oldPort
  $env:CODOT_NODE_BIN=$oldBin
  $absolute=[IO.Path]::GetFullPath($temp)
  if ((Split-Path -Leaf $absolute) -match '^codot-qa [0-9a-f]{32}$' -and (Split-Path -Parent $absolute) -eq [IO.Path]::GetTempPath().TrimEnd('\')) {
    Remove-Item -LiteralPath $absolute -Recurse -Force
  }
}
