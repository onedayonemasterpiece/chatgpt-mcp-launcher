#Requires -Version 5.1
<#
Public one-time bootstrap and 15-minute lightweight updater.
No Git, administrator rights, ChatGPT Desktop, dot or SSH forward required.
Install once with -Install; the same file is copied into LOCALAPPDATA
and run by Windows Task Scheduler thereafter.
#>
param(
  [switch]$Install,
  [switch]$Check,
  [switch]$Manual,
  [switch]$Status,
  [string]$Root = (Join-Path $env:LOCALAPPDATA 'ChatGPTMcpLauncher')
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$repo = 'onedayonemasterpiece/chatgpt-mcp-launcher'
$taskName = 'ChatGPT MCP Launcher Updates'
$protocolName = 'chatgpt-mcp-update'
$ext = Join-Path $Root 'source\chatgpt-launcher\extension'
$marker = Join-Path $ext 'dev-revision.json'
$statusPath = Join-Path $ext 'updater-status.json'
$updater = Join-Path $Root 'updater.ps1'
$utf8 = [System.Text.UTF8Encoding]::new($false)
$mutex = $null
$lockHeld = $false
$workspace = $null
$targetRevision = $null
$checkId = [guid]::NewGuid().ToString('N')
$checkStartedAt = [DateTime]::UtcNow.ToString('o')
$checkTrigger = if ($Manual) {'manual'} elseif ($Install) {'install'} else {'scheduled'}

function Read-Json([string]$Path) {
  if(!(Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) }
  catch { return $null }
}
function Atomic-Text([string]$Path,[string]$Body) {
  $directory = Split-Path -Parent $Path
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $temp = Join-Path $directory ('.launcher-'+[guid]::NewGuid().ToString('N')+'.tmp')
  try {
    [System.IO.File]::WriteAllText($temp,$Body,$utf8)
    Move-Item -LiteralPath $temp -Destination $Path -Force -ErrorAction Stop
  } finally {
    if(Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
}
function Atomic-File([string]$Source,[string]$Destination) {
  $directory = Split-Path -Parent $Destination
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $temp = Join-Path $directory ('.launcher-'+[guid]::NewGuid().ToString('N')+'.tmp')
  try {
    Copy-Item -LiteralPath $Source -Destination $temp -ErrorAction Stop
    Move-Item -LiteralPath $temp -Destination $Destination -Force -ErrorAction Stop
  } finally {
    if(Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
}
function Sha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Report-Status([string]$State,[string]$ErrorCode='') {
  if(!(Test-Path -LiteralPath $ext -PathType Container)) { return }
  $current = Read-Json $marker
  $rev = if($null -ne $current) { $current.revision } else { $null }
  $record = [ordered]@{
    schema_version = 1
    checked_at = [DateTime]::UtcNow.ToString('o')
    check_id = $checkId
    started_at = $checkStartedAt
    trigger = $checkTrigger
    state = $State
    installed_revision = $rev
    source_revision = $targetRevision
    error_code = if($ErrorCode) { $ErrorCode } else { $null }
    interval_minutes = 15
  }
  Atomic-Text $statusPath ($record|ConvertTo-Json -Compress -Depth 3)
}
function Is-Installed([string]$Revision) {
  $data = Read-Json $marker
  if($null -eq $data -or $data.revision -ne $Revision -or $data.schema_version -ne 2) { return $false }
  $bg = Join-Path $ext 'background.js'
  $driver = Join-Path $ext ('page-driver-'+$Revision+'.js')
  $build = Join-Path $ext 'build-info.js'
  if(!(Test-Path $bg) -or !(Test-Path $driver) -or !(Test-Path $build)) { return $false }
  try {
    return ((Sha256 $bg) -eq $data.background_sha256 -and
            (Sha256 $driver) -eq $data.driver_sha256)
  } catch { return $false }
}
function Install-Schedule {
  if(!(Test-Path -LiteralPath $updater -PathType Leaf)) { throw 'updater_script_missing' }
  $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$updater+'" -Check -Root "'+$Root+'"'
  $action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $arguments
  $userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $timeTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval ([TimeSpan]::FromMinutes(15))
  $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
  $trigger = @($timeTrigger,$logonTrigger)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Write-Host 'Scheduled update check installed (every 15 minutes, catch-up and logon enabled).'
}
function Schedule-IsCurrent {
  try {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    $userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $timeTriggers = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' })
    $logonTriggers = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' })
    return [bool]($task.Settings.StartWhenAvailable -and
      $timeTriggers.Count -eq 1 -and $timeTriggers[0].Repetition.Interval -eq 'PT15M' -and
      $logonTriggers.Count -eq 1 -and $logonTriggers[0].UserId -eq $userId)
  } catch {
    return $false
  }
}
function Install-UpdateProtocol {
  if(!(Test-Path -LiteralPath $updater -PathType Leaf)) { throw 'update_handler_missing' }
  $base = 'Registry::HKEY_CURRENT_USER\Software\Classes\' + $protocolName
  $cmdKey = $base + '\shell\open\command'
  $vbsPath = Join-Path $Root 'launch-update.vbs'
  $wscript = Join-Path $env:WINDIR 'System32\wscript.exe'
  $powershell = Join-Path $PSHOME 'powershell.exe'
  foreach($path in @($vbsPath,$updater,$Root,$powershell)) {
    if($path.Contains('"') -or $path.Contains([char]10) -or $path.Contains([char]13)) { throw 'invalid_launcher_path' }
  }
  $arguments = '"' + $powershell + '" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $updater + '" -Manual -Root "' + $Root + '"'
  $vbs = 'Set sh = CreateObject("WScript.Shell")' + [Environment]::NewLine +
    'sh.Run "' + $arguments.Replace('"','""') + '", 0, False' + [Environment]::NewLine
  $existing = if(Test-Path -LiteralPath $vbsPath) {[System.IO.File]::ReadAllText($vbsPath)} else {$null}
  if($existing -cne $vbs) {
    $temp = $vbsPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
      [System.IO.File]::WriteAllText($temp,$vbs,[System.Text.Encoding]::Unicode)
      Move-Item -LiteralPath $temp -Destination $vbsPath -Force
    } finally { if(Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force } }
  }
  $launch = '"' + $wscript + '" //B //NoLogo "' + $vbsPath + '"'
  New-Item -Path $base -Force | Out-Null
  if((Get-Item $base).GetValue('') -cne 'URL:ChatGPT MCP Launcher update') {
    Set-Item -Path $base -Value 'URL:ChatGPT MCP Launcher update'
  }
  if((Get-Item $base).GetValue('URL Protocol') -ne '') {
    New-ItemProperty -Path $base -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
  }
  New-Item -Path $cmdKey -Force | Out-Null
  if((Get-Item $cmdKey).GetValue('') -cne $launch) { Set-Item -Path $cmdKey -Value $launch }
  if($Install) { Write-Host 'Silent update button handler installed (no visible PowerShell console).' }
}
function Invoke-WithTransientRetry {
  param(
    [Parameter(Mandatory=$true)][scriptblock]$Operation,
    [Parameter(Mandatory=$true)][string]$Description,
    [int]$Attempts = 3,
    [int]$DelaySeconds = 2
  )
  for($attempt=1; $attempt -le $Attempts; $attempt++) {
    try {
      return (& $Operation)
    } catch {
      $exception = $_.Exception
      $webException = $exception
      while($webException -and !($webException -is [System.Net.WebException])) {
        $webException = $webException.InnerException
      }
      $response = $null
      if($webException) { try { $response = $webException.Response } catch {} }
      $httpStatus = 0
      if($response -and $response.StatusCode) { $httpStatus = [int]$response.StatusCode }
      $transient = ($httpStatus -in @(408,429) -or ($httpStatus -ge 500 -and $httpStatus -le 599))
      if(!$response -and $webException) {
        $transient = $webException.Status -in @(
          [System.Net.WebExceptionStatus]::Timeout,
          [System.Net.WebExceptionStatus]::ConnectFailure,
          [System.Net.WebExceptionStatus]::NameResolutionFailure,
          [System.Net.WebExceptionStatus]::ProxyNameResolutionFailure,
          [System.Net.WebExceptionStatus]::ConnectionClosed,
          [System.Net.WebExceptionStatus]::ReceiveFailure,
          [System.Net.WebExceptionStatus]::SendFailure,
          [System.Net.WebExceptionStatus]::KeepAliveFailure,
          [System.Net.WebExceptionStatus]::PipelineFailure,
          [System.Net.WebExceptionStatus]::RequestCanceled
        )
      }
      if(!$transient -or $attempt -ge $Attempts) { throw }
      $delay = [int][Math]::Min(8,($DelaySeconds * [Math]::Pow(2,($attempt-1))))
      Write-Host ("Temporary network failure while "+$Description+" (attempt "+$attempt+" of "+$Attempts+"); retrying in "+$delay+" seconds.")
      if($delay -gt 0) { Start-Sleep -Seconds $delay }
    }
  }
  throw 'transient_retry_exhausted'
}
function Latest-Revision {
  $api = 'https://api.github.com/repos/'+$repo+'/commits/main'
  $headers = @{'User-Agent'='ChatGPT-MCP-Launcher-Updater/1.0';'Accept'='application/vnd.github+json'}
  $response = Invoke-WithTransientRetry -Description 'checking GitHub revision' -Operation {
    Invoke-RestMethod -Uri $api -Headers $headers -TimeoutSec 20 -ErrorAction Stop
  }
  $sha = [string]$response.sha
  if($sha -notmatch '^[a-f0-9]{40}$') { throw 'github_commit_sha_invalid' }
  return $sha
}

try {
  if($Status) {
    $latest=Read-Json $marker
    $state=Read-Json $statusPath
    Write-Host ('Installed SHA: '+$(if($latest) {$latest.revision} else {'not installed'}))
    Write-Host ('Updater state: '+$(if($state) {$state.state} else {'not initialized'}))
    Write-Host ('Last checked: '+$(if($state) {$state.checked_at} else {'never'}))
    if($state -and $state.error_code) {Write-Host ('Error code: '+$state.error_code)}
    & schtasks.exe /Query /TN $taskName /FO LIST 2>$null
    if($LASTEXITCODE -ne 0) { Write-Host 'Update task: not registered' }
    exit 0
  }

  New-Item -ItemType Directory -Path $Root -Force | Out-Null
  $mutex = [System.Threading.Mutex]::new($false,'Local\ChatGPTMcpLauncherPublicUpdate')
  $lockHeld = $mutex.WaitOne(0)
  if(!$lockHeld) { throw 'updater_already_running' }
  if((Test-Path -LiteralPath $updater -PathType Leaf) -and
    ($Install -or $Manual -or !(Schedule-IsCurrent))) { Install-Schedule }

  # Report progress immediately, including when no archive download is needed.
  Report-Status 'checking'
  # Small independent public GitHub SHA check every 15 minutes or by button.
  $targetRevision = Latest-Revision
  if(Is-Installed $targetRevision) {
    Report-Status 'current'
    Write-Host ('Already current: '+$targetRevision)
  } else {
    $workspace = Join-Path $env:TEMP ('chatgpt-mcp-launcher-'+[guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $workspace -Force | Out-Null
    $zipPath = Join-Path $workspace 'source.zip'
    $expanded = Join-Path $workspace 'expanded'
    $downloadUrl = 'https://codeload.github.com/'+$repo+'/zip/'+$targetRevision
    Invoke-WithTransientRetry -Description 'downloading GitHub archive' -Operation {
      if(Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
      Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop
    }
    if((Get-Item -LiteralPath $zipPath).Length -lt 1000) { throw 'github_archive_too_small' }
    Expand-Archive -LiteralPath $zipPath -DestinationPath $expanded -Force
    $dirs = @(Get-ChildItem -LiteralPath $expanded -Directory)
    if($dirs.Count -ne 1) { throw 'github_archive_structure_invalid' }
    $source = $dirs[0].FullName
    $sourceExt = Join-Path $source 'extension'
    $required = @('manifest.json','background.js','page-driver.js','popup.html','popup.js')
    foreach($file in $required) {
      if(!(Test-Path -LiteralPath (Join-Path $sourceExt $file) -PathType Leaf)) {
        throw 'required_extension_source_missing'
      }
    }
    $sourceInstaller = Join-Path $source 'install.ps1'
    if(!(Test-Path -LiteralPath $sourceInstaller -PathType Leaf)) {
      throw 'public_updater_missing'
    }

    # Copy source files atomically; immutable per-commit page driver means a
    # running old worker cannot unknowingly execute the new injected driver.
    $driverName = 'page-driver-'+$targetRevision+'.js'
    $driverTarget = Join-Path $ext $driverName
    if(Test-Path -LiteralPath $driverTarget) {
      if((Sha256 $driverTarget) -ne (Sha256 (Join-Path $sourceExt 'page-driver.js'))) {
        throw 'immutable_driver_conflict'
      }
    } else {
      Atomic-File (Join-Path $sourceExt 'page-driver.js') $driverTarget
    }

    # Keep the previously installed Chrome extension DIRECTORY and settings.
    foreach($file in $required) {
      Atomic-File (Join-Path $sourceExt $file) (Join-Path $ext $file)
    }

    $backgroundHash = Sha256 (Join-Path $ext 'background.js')
    $driverHash = Sha256 $driverTarget
    $build = [ordered]@{
      revision = $targetRevision
      background_sha256 = $backgroundHash
      driver_file = $driverName
      driver_sha256 = $driverHash
    }
    $buildJs = 'globalThis.CHATGPT_LAUNCHER_BUILD = Object.freeze('+($build|ConvertTo-Json -Compress -Depth 3)+');'
    Atomic-Text (Join-Path $ext 'build-info.js') $buildJs
    Atomic-File $sourceInstaller $updater

    # Final marker is written only after all new files are present and checked.
    $stamp = [ordered]@{
      schema_version = 2
      revision = $targetRevision
      background_sha256 = $backgroundHash
      driver_sha256 = $driverHash
    }
    Atomic-Text $marker ($stamp|ConvertTo-Json -Compress -Depth 3)
    if(!(Is-Installed $targetRevision)) { throw 'local_integrity_verification_failed' }
    Report-Status 'updated'
    Write-Host ('Installed GitHub revision: '+$targetRevision)
  }
  # A scheduled check after an in-place updater replacement repairs any legacy task.
  if(!(Schedule-IsCurrent)) { Install-Schedule }
  # Self-heal the native button handler on normal scheduled/manual checks too.
  Install-UpdateProtocol
  Write-Host ('Chrome unpacked extension: '+$ext)
  Write-Host 'Chrome: chrome://extensions -> Developer mode -> Load unpacked (once) -> path above.'
  Write-Host 'The Chrome update button now triggers a silent WScript launcher. Chrome may ask permission to open the app.'
  Write-Host 'Load this same extension directory once in each Chrome profile that should use the Launcher; each profile keeps its own device ID and token.'
  Write-Host 'When Chrome reloads, active and installed revisions are reported to MCP.'
} catch {
  $exception = $_.Exception
  $webException = $exception
  while($webException -and !($webException -is [System.Net.WebException])) {
    $webException = $webException.InnerException
  }
  if($webException) {
    $httpStatus = 0
    try {
      if($webException.Response -and $webException.Response.StatusCode) {
        $httpStatus = [int]$webException.Response.StatusCode
      }
    } catch {}
    $code = if($httpStatus -gt 0) {
      'webexception_http_'+$httpStatus
    } else {
      'webexception_'+$webException.Status.ToString().ToLowerInvariant()
    }
  } else {
    $code = if($exception.Message -cmatch '^[a-z][a-z0-9_]{0,59}$') {
      [string]$exception.Message
    } else { $exception.GetType().Name+'_'+$exception.HResult.ToString('X8') }
  }
  $code = ($code -replace '[^A-Za-z0-9_-]','_').ToLowerInvariant()
  if($code.Length -gt 60 -or $code.Length -lt 1) {$code='updater_failed'}
  # A contender that did not acquire the mutex must not overwrite the
  # checking/final status owned by the updater that is already running.
  try {
    if($lockHeld -or $code -ne 'updater_already_running') { Report-Status 'error' $code }
  } catch {}
  Write-Host ('Installer/update failed: '+$code)
  exit 1
} finally {
  if($workspace -and (Test-Path -LiteralPath $workspace)) {
    Remove-Item -LiteralPath $workspace -Recurse -Force -ErrorAction SilentlyContinue
  }
  if($lockHeld) { $mutex.ReleaseMutex() }
  if($mutex) { $mutex.Dispose() }
}
