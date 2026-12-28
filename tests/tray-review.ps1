# Compile the shipping tray without running Main, connecting to a daemon or displaying notifications.
$ErrorActionPreference = 'Stop'
$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'desktop\CoDotTray.cs'
$csc = Get-Item "$env:WINDIR\Microsoft.NET\Framework*\v4.0.30319\csc.exe" | Select-Object -Last 1
if (!$csc) { throw 'Missing .NET Framework compiler' }
$exe = Join-Path ([IO.Path]::GetTempPath()) ("codot-review-" + [guid]::NewGuid().ToString('N') + '.exe')
try {
  & $csc.FullName /nologo /codepage:65001 /target:winexe /optimize+ "/out:$exe" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll $source
  if ($LASTEXITCODE -ne 0) { throw 'Tray compilation failed' }
  $asm = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($exe))
  $type = $asm.GetType('CoDotDesktop.ReviewReminder', $true)
  $state = [Activator]::CreateInstance($type, $true)
  $due = $type.GetMethod('DueCount', [Reflection.BindingFlags]'Instance,NonPublic')
  $start = [DateTime]::UtcNow
  function Assert-ReviewCount([string]$body, [bool]$enabled, [int]$second, [long]$expected) {
    $actual = $due.Invoke($state, @($body, $enabled, $start.AddSeconds($second)))
    if ($actual -ne $expected) { throw "At $second s expected $expected, got $actual for $body" }
  }
  $first = '{"pending_final":3,"oldest_final_seq":4294967297,"oldest_final_age_ms":30000}'
  $next = $first.Replace('4294967297', '4294967298')
  Assert-ReviewCount '{}' $true 0 0
  Assert-ReviewCount $first $false 0 0
  Assert-ReviewCount ($first.Replace(':3,', ':0,')) $true 0 0
  Assert-ReviewCount ($first.Replace('30000', '29999')) $true 0 0
  Assert-ReviewCount ($first.Replace('30000', 'null')) $true 0 0
  Assert-ReviewCount ($first.Replace('4294967297', '0')) $true 0 0
  Assert-ReviewCount $first $true 0 3
  Assert-ReviewCount $next $true 119 0
  Assert-ReviewCount ($first.Replace(':3,', ':4,')) $true 120 0
  Assert-ReviewCount $next $true 120 3
  Assert-ReviewCount $next $true 600 0
  Write-Output 'Tray compiled. Review reminders passed 11 offline checks.'
} finally {
  if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe -Force }
}
