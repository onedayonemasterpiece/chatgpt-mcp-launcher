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
  $scheduleCurrentDefinition = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Schedule-IsCurrent'}, $true)
  if(!$scheduleCurrentDefinition) { throw 'Schedule-IsCurrent helper is missing' }
  . ([scriptblock]::Create($scheduleCurrentDefinition.Extent.Text))
  $definition = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Install-Schedule'}, $true)
  . ([scriptblock]::Create($definition.Extent.Text))

  # Simulate the legacy installed task: same 15-minute repetition, but no
  # catch-up flag and no user-logon trigger. The normal updater check must
  # recognise it as stale and replace it before network access.
  $oldAction = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument '-NoProfile -NonInteractive -Command "exit 0"'
  $oldTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval ([TimeSpan]::FromMinutes(15))
  $oldSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $oldUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $oldPrincipal = New-ScheduledTaskPrincipal -UserId $oldUser -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $taskName -Action $oldAction -Trigger $oldTrigger -Settings $oldSettings -Principal $oldPrincipal -Force | Out-Null
  if(Schedule-IsCurrent) { throw 'Legacy updater task must be recognised as stale' }
  if(!(Schedule-IsCurrent)) { Install-Schedule }
  if(!(Schedule-IsCurrent)) { throw 'Scheduled updater migration did not install the recovery triggers' }
  $task = Get-ScheduledTask -TaskName $taskName
  if (!$task.Settings.StartWhenAvailable) {
    throw 'Updater must catch up when a scheduled run was missed while the machine or network was unavailable'
  }
  $timeTriggers = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' })
  $logonTriggers = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' })
  if ($timeTriggers.Count -ne 1 -or $timeTriggers[0].Repetition.Interval -ne 'PT15M') {
    throw 'Updater must retain its recurring 15-minute time trigger'
  }
  $expectedUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  if ($logonTriggers.Count -ne 1 -or $logonTriggers[0].UserId -ne $expectedUser) {
    throw 'Updater must run for the installing user after the next interactive logon'
  }
  if ($task.Settings.DisallowStartIfOnBatteries -or $task.Settings.StopIfGoingOnBatteries) {
    throw 'Updater must not be stopped or refused just because the laptop is on battery'
  }
  Start-ScheduledTask -TaskName $taskName
  for ($n=0; $n -lt 30 -and !(Test-Path $receipt); $n++) { Start-Sleep -Seconds 1 }
  if (!(Test-Path $receipt) -or (Get-Content -Raw $receipt) -ne $Root) {
    throw 'Registered scheduler command did not execute in its configured installation root'
  }
  Write-Host 'PASS: scheduled updater executes with custom root and permits battery operation'
  # A hidden manual contender must not overwrite progress from the updater holding the mutex.
  $extensionRoot = Join-Path $Root 'source\chatgpt-launcher\extension'
  New-Item -ItemType Directory -Force -Path $extensionRoot | Out-Null
  $busyStatusPath = Join-Path $extensionRoot 'updater-status.json'
  $activeStatusBody = '{"schema_version":1,"checked_at":"2026-12-26T17:00:00Z","check_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","started_at":"2026-12-26T17:00:00Z","trigger":"scheduled","state":"checking","installed_revision":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","source_revision":null,"error_code":null,"interval_minutes":15}'
  [System.IO.File]::WriteAllText($busyStatusPath,$activeStatusBody,[System.Text.UTF8Encoding]::new($false))
  $busyMutex = [System.Threading.Mutex]::new($false,'Local\ChatGPTMcpLauncherPublicUpdate')
  $busyHeld = $busyMutex.WaitOne(0)
  try {
    if (!$busyHeld) { throw 'Fixture could not acquire updater mutex' }
    & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installer -Manual -Root $Root
    $busyExit = $LASTEXITCODE
    $busyStatusAfter = Get-Content -Raw $busyStatusPath
    if ($busyExit -ne 1 -or $busyStatusAfter -cne $activeStatusBody) {
      throw 'Contended manual updater must leave the active updater status untouched'
    }
    Write-Host 'PASS: contended manual updater does not overwrite the active updater status or modify source'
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
