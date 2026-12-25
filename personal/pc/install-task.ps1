# The scheduled task that keeps the frontend builds on this PC up to date. Windows PowerShell 5.1, no admin.
#   powershell -ExecutionPolicy Bypass -File install-task.ps1 install -SshHost <host> -RemoteFolder <folder>
#   powershell -ExecutionPolicy Bypass -File install-task.ps1 status | uninstall
# "xml" prints the task that install would register and changes nothing.
param(
  [Parameter(Position = 0)][ValidateSet('install', 'uninstall', 'status', 'xml')][string]$Action = 'status',
  [string]$SshHost,
  [string]$RemoteFolder,
  [string]$Frontend = "$env:LOCALAPPDATA\t3-frontend",
  [string]$AppExe = "$env:LOCALAPPDATA\Programs\t3-code-desktop\T3 Code (Nightly).exe",
  [string]$Scripts = "$env:LOCALAPPDATA\t3-frontend-pull",
  [string]$TaskName = 'T3 frontend builds'
)
$ErrorActionPreference = 'Stop'
$files = 'pull.mjs', 't3-frontend.mjs', 'frontend-picker.html'

function Get-NodePath {
  $node = "$env:ProgramFiles\nodejs\node.exe"
  if (-not (Test-Path -LiteralPath $node)) { throw "Node is not at $node" }
  $version = & $node -p 'process.versions.node'
  if ([int]($version -split '\.')[0] -lt 24) { throw "Node 24 or newer is needed; $node is $version" }
  $node
}

function Get-TaskXml([string]$Node) {
  if ($SshHost -notmatch '^[A-Za-z0-9][\w.@-]*$') { throw 'Give -SshHost' }
  if ($RemoteFolder -notmatch '^/?\w[\w./-]*$') { throw 'Give -RemoteFolder, absolute or relative to the home folder there' }
  $values = @($Node, "$Scripts\pull.mjs", $SshHost, $RemoteFolder, $Frontend, $AppExe)
  foreach ($value in $values) { if ($value -match '"|\\$') { throw "Not usable in a command line: $value" } }
  foreach ($path in $Scripts, $Frontend, $AppExe) {
    if (-not [IO.Path]::IsPathRooted($path)) { throw "Not an absolute path: $path" }
  }
  $quoted = ($values | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $arguments = [Security.SecurityElement]::Escape("--headless $quoted")
  $conhost = [Security.SecurityElement]::Escape("$env:SystemRoot\System32\conhost.exe")
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  # conhost --headless gives node a console without a window, and hides its exit code: "status" reads
  # what the run itself wrote down. Priority 7 is below normal, for disk use too.
  @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Fetches new T3 Code frontend builds. Made by install-task.ps1.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <UserId>$user</UserId>
      <Delay>PT1M</Delay>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT10M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:05:00</StartBoundary>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$user</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT40M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$conhost</Command>
      <Arguments>$arguments</Arguments>
      <WorkingDirectory>$([Security.SecurityElement]::Escape($Scripts))</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}

function Stop-Run {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

switch ($Action) {
  'xml' { Get-TaskXml (Get-NodePath) }
  'install' {
    $xml = Get-TaskXml (Get-NodePath)
    if (-not (Test-Path -LiteralPath $AppExe)) { throw "The app is not at $AppExe" }
    Stop-Run
    New-Item -ItemType Directory -Force -Path $Scripts | Out-Null
    foreach ($file in $files) { Copy-Item -LiteralPath "$PSScriptRoot\$file" -Destination $Scripts -Force }
    Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    "Installed '$TaskName'. The first run has started."
    "When it is done, choose View > Use Custom Frontend in the app and pick: $Frontend"
  }
  'uninstall' {
    Stop-Run
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
    foreach ($file in $files) { Remove-Item -LiteralPath "$Scripts\$file" -Force -ErrorAction SilentlyContinue }
    if ((Test-Path -LiteralPath $Scripts) -and -not (Get-ChildItem -LiteralPath $Scripts -Force)) { Remove-Item -LiteralPath $Scripts }
    "Removed '$TaskName' and its scripts. The builds are still in $Frontend, because the app may be using them."
    "To remove those too: Restore Bundled Frontend in the app's View menu, then delete that folder and $Frontend-work"
  }
  'status' {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { "'$TaskName' is not installed" }
    else {
      $info = $task | Get-ScheduledTaskInfo
      "'$TaskName': $($task.State), last start $($info.LastRunTime), next $($info.NextRunTime)"
    }
    $state = "$Frontend-work\state.json"
    if (Test-Path -LiteralPath $state) {
      $last = Get-Content -LiteralPath $state -Raw -Encoding UTF8 | ConvertFrom-Json
      "Last finished run: $($last.time)"
      $last.status | Format-List
    }
  }
}
