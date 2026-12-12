$ErrorActionPreference = 'Stop'
$Root = Join-Path $env:RUNNER_TEMP 'Launcher Schedule With Spaces'
$updater = Join-Path $Root 'updater.ps1'
$taskName = 'LauncherScheduleFixture-' + $PID
$receipt = Join-Path $Root 'receipt.txt'
try {
  New-Item -ItemType Directory -Path $Root -Force | Out-Null
  @'
param([switch]$Check,[string]$Root)
if (!$Check -or !$Root) { exit 2 }
Set-Content -LiteralPath (Join-Path $Root 'receipt.txt') -Value $Root -NoNewline
'@ | Set-Content -LiteralPath $updater -Encoding ASCII
  $installer = Join-Path $PSScriptRoot '..\install.ps1'
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($installer, [ref]$null, [ref]$null)
  $retryDefinition = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-WithTransientRetry'}, $true)
  if(!$retryDefinition) { throw 'Transient retry helper is missing from updater' }
  . ([scriptblock]::Create($retryDefinition.Extent.Text))
  $retryState = [pscustomobject]@{attempts=0}
  $retryResult = Invoke-WithTransientRetry -Description 'retry fixture' -Attempts 3 -DelaySeconds 0 -Operation {
    $retryState.attempts++
    if($retryState.attempts -lt 3) {
      throw [System.Net.WebException]::new('temporary transport failure',[System.Net.WebExceptionStatus]::Timeout)
    }
    'ok'
  }
  if($retryResult -ne 'ok' -or $retryState.attempts -ne 3) {
    throw 'Transient network errors must retry and then return the successful result'
  }
  $permanentState = [pscustomobject]@{attempts=0}
  try {
    Invoke-WithTransientRetry -Description 'permanent fixture' -Attempts 3 -DelaySeconds 0 -Operation {
      $permanentState.attempts++
      throw [System.IO.IOException]::new('permanent fixture failure')
    }
    throw 'Permanent failures must not be swallowed'
  } catch {
    if($_.Exception.Message -eq 'Permanent failures must not be swallowed') { throw }
  }
  if($permanentState.attempts -ne 1) {
    throw 'Permanent failures must not be retried'
  }
  Write-Host 'PASS: transient network failures retry; permanent failures stop immediately'
  $definition = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Install-Schedule'}, $true)
  . ([scriptblock]::Create($definition.Extent.Text))
  Install-Schedule
  $task = Get-ScheduledTask -TaskName $taskName
  if ($task.Settings.DisallowStartIfOnBatteries -or $task.Settings.StopIfGoingOnBatteries) {
    throw 'Updater must not be stopped or refused just because the laptop is on battery'
  }
  Start-ScheduledTask -TaskName $taskName
  for ($n=0; $n -lt 30 -and !(Test-Path $receipt); $n++) { Start-Sleep -Seconds 1 }
  if (!(Test-Path $receipt) -or (Get-Content -Raw $receipt) -ne $Root) {
    throw 'Registered scheduler command did not execute in its configured installation root'
  }
  Write-Host 'PASS: scheduled updater executes with custom root and permits battery operation'
  # A hidden manual check must report contention to the popup, not silently exit OK.
  New-Item -ItemType Directory -Force -Path (Join-Path $Root 'source\chatgpt-launcher\extension') | Out-Null
  $busyMutex = [System.Threading.Mutex]::new($false,'Local\ChatGPTMcpLauncherPublicUpdate')
  $busyHeld = $busyMutex.WaitOne(0)
  try {
    if (!$busyHeld) { throw 'Fixture could not acquire updater mutex' }
    & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installer -Manual -Root $Root
    $busyExit = $LASTEXITCODE
    $busyStatus = Get-Content -Raw (Join-Path $Root 'source\chatgpt-launcher\extension\updater-status.json') | ConvertFrom-Json
    if ($busyExit -ne 1 -or $busyStatus.state -ne 'error' -or $busyStatus.error_code -ne 'updater_already_running' -or $busyStatus.trigger -ne 'manual' -or !$busyStatus.check_id) {
      throw 'Contended manual updater must return a correlated terminal error'
    }
    Write-Host 'PASS: contended manual updater reports its exact reason without downloading or modifying source'
    $global:LASTEXITCODE = 0 # The child failure above is the expected assertion outcome.
  } finally {
    if ($busyHeld) { $busyMutex.ReleaseMutex() }
    $busyMutex.Dispose()
  }
  # Localized platform messages must leave a useful, payload-free error code.
  $latest = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Latest-Revision'}, $true)
  $fixture = Join-Path $Root 'localized-updater.ps1'
  $localized = 'function Latest-Revision { throw [System.IO.IOException]::new("' + [char]0x041e + [char]0x0448 + [char]0x0438 + [char]0x0431 + [char]0x043a + [char]0x0430 + '") }'
  $ast.Extent.Text.Replace($latest.Extent.Text, $localized) | Set-Content -LiteralPath $fixture -Encoding UTF8
  & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $fixture -Manual -Root $Root
  $localizedExit = $LASTEXITCODE
  $localizedStatus = Get-Content -Raw (Join-Path $Root 'source\chatgpt-launcher\extension\updater-status.json') | ConvertFrom-Json
  if ($localizedExit -ne 1 -or $localizedStatus.state -ne 'error' -or $localizedStatus.error_code -ne 'ioexception_80131620') {
    throw 'Localized updater failure must retain exception type and HRESULT without private message text'
  }
  Write-Host 'PASS: localized updater failure retains a stable diagnostic code'
  $global:LASTEXITCODE = 0
} finally {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  if (Test-Path $Root) { Remove-Item $Root -Recurse -Force }
}
