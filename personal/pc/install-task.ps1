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
  [ValidatePattern('^\w[\w .-]*$')][string]$TaskName = 'T3 frontend builds',
  [int]$WaitSeconds = 600
)
$ErrorActionPreference = 'Stop'
$files = 'pull.mjs', 't3-frontend.mjs', 'frontend-picker.html'
$marker = '.t3-frontend'
$description = 'Fetches new T3 Code frontend builds. Made by install-task.ps1.'
$lastRun = "$Scripts\last-run.json"

# Everything is under %LOCALAPPDATA%, where other accounts of this PC can't write, and only in folders of our own.
function Assert-OurFolder([string]$Path) {
  if ($Path -match '[%"*?<>|\r\n]' -or $Path -notmatch '^[A-Za-z]:\\[^:]+$') { throw "Not usable as a folder here: $Path" }
  $full = [IO.Path]::GetFullPath($Path)
  $base = [IO.Path]::GetFullPath($env:LOCALAPPDATA).TrimEnd('\')
  if ($full -ne $Path -or -not $full.StartsWith("$base\", 'OrdinalIgnoreCase')) { throw "Must be a plain path under ${base}: $Path" }
  for ($at = $full; $at.Length -gt $base.Length; $at = Split-Path -Parent $at) {
    $item = Get-Item -LiteralPath $at -Force -ErrorAction SilentlyContinue
    if ($item -and (-not $item.PSIsContainer -or $item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Not a plain folder: $at" }
  }
  if ((Test-Path -LiteralPath $full) -and -not (Test-Path -LiteralPath "$full\$marker" -PathType Leaf) -and (Get-ChildItem -LiteralPath $full -Force)) {
    throw "$full has other files in it; choose a new or empty folder"
  }
}

function Assert-Folders {
  $all = $Scripts, $Frontend, "$Frontend-work"
  $all | ForEach-Object { Assert-OurFolder $_ }
  foreach ($one in $all) { foreach ($other in $all) {
    if ("$one\".StartsWith("$other\", 'OrdinalIgnoreCase') -and $one -ne $other) { throw "$one is inside $other" }
  } }
  if ($Scripts -eq $Frontend -or $Scripts -eq "$Frontend-work") { throw 'Scripts and Frontend must be different folders' }
}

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
  foreach ($value in $values) { if ($value -match '["%\r\n]|\\$') { throw "Not usable in a command line: $value" } }
  Assert-Folders
  if ($AppExe -notmatch '^[A-Za-z]:\\') { throw "Not an absolute path: $AppExe" }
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
    <Description>$description</Description>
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

function Get-NamedTask { Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue }

function Test-OurTask($Task) {
  $exec = @($Task.Actions)
  $Task.Description -eq $description -and $exec.Count -eq 1 -and
    $exec[0].Execute -like '*\conhost.exe' -and $exec[0].Arguments -like '--headless *\pull.mjs" *'
}

function Assert-TaskIsOurs {
  $task = Get-NamedTask
  if ($task -and -not (Test-OurTask $task)) { throw "There is another task named '$TaskName' that this script did not make. Nothing was changed; use -TaskName" }
}

function Get-LastRun {
  if (-not (Test-Path -LiteralPath $lastRun)) { return }
  try { Get-Content -LiteralPath $lastRun -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
}

# Ending the task ends conhost but can leave the node it started. That one is found by the process number it
# wrote down itself, and ended only if its start time and command line fit too.
function Stop-Run {
  if (Get-NamedTask) { Stop-ScheduledTask -TaskName $TaskName -TaskPath '\' }
  $record = "$Frontend-work\run.json"
  if (-not (Test-Path -LiteralPath "$Frontend-work\$marker") -or -not (Test-Path -LiteralPath $record)) { return }
  try { $run = Get-Content -LiteralPath $record -Raw | ConvertFrom-Json } catch { return }
  $process = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$run.pid)"
  if (-not $process) { return }
  $started = ([DateTimeOffset]$process.CreationDate).ToUnixTimeMilliseconds()
  $ours = $process.Name -eq 'node.exe' -and [Math]::Abs($started - [long]$run.started) -lt 5000 -and
    "$($process.CommandLine)".IndexOf("$Scripts\pull.mjs", [StringComparison]::OrdinalIgnoreCase) -ge 0
  if ($ours) { Stop-Process -Id $process.ProcessId -Force; "Ended the run that was going on (process $($process.ProcessId))" }
  else { "Left process $($run.pid) alone: it is not the run that $record tells about" }
}

switch ($Action) {
  'xml' { Get-TaskXml (Get-NodePath) }
  'install' {
    $xml = Get-TaskXml (Get-NodePath)
    Assert-TaskIsOurs
    if (-not (Test-Path -LiteralPath $AppExe)) { throw "The app is not at $AppExe" }
    Stop-Run
    New-Item -ItemType Directory -Force -Path $Scripts | Out-Null
    Set-Content -LiteralPath "$Scripts\$marker" -Value 'Made by install-task.ps1' -Encoding ASCII
    foreach ($file in $files) { Copy-Item -LiteralPath "$PSScriptRoot\$file" -Destination $Scripts -Force }
    if (Test-Path -LiteralPath $lastRun) { Remove-Item -LiteralPath $lastRun -Force }
    Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Xml $xml -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
    "Installed '$TaskName'. Waiting for its first run, at most $WaitSeconds seconds."
    $until = (Get-Date).AddSeconds($WaitSeconds)
    while (-not ($run = Get-LastRun) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
    if ($run -and $run.installedReady) {
      "Ready. In the app, choose View > Use Custom Frontend and pick this folder: $Frontend"
      if ($run.error) { "The run also had a problem: $($run.error)" }
    } else {
      $reason = if (-not $run) { "the first run has not finished after $WaitSeconds seconds" }
        elseif ($run.error) { $run.error } else { 'the installed app has no build yet' }
      "Not ready: $reason"
      "Don't choose $Frontend in the app yet. The task tries again every 10 minutes; ask with: status"
    }
  }
  'uninstall' {
    Assert-Folders
    Assert-TaskIsOurs
    Stop-Run
    if (Get-NamedTask) {
      Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
      "Removed the task '$TaskName'"
    }
    if (Test-Path -LiteralPath "$Scripts\$marker") {
      foreach ($file in $files + 'last-run.json' + $marker) {
        if (Test-Path -LiteralPath "$Scripts\$file") { Remove-Item -LiteralPath "$Scripts\$file" -Force }
      }
      if (-not (Get-ChildItem -LiteralPath $Scripts -Force)) { Remove-Item -LiteralPath $Scripts }
    }
    foreach ($folder in $Scripts, $Frontend, "$Frontend-work") {
      if (Test-Path -LiteralPath $folder) { "Still there: $folder" }
    }
    "The builds are kept because the app may be using them. To remove them: choose Restore Bundled Frontend in the app's View menu, then delete those folders."
  }
  'status' {
    $task = Get-NamedTask
    if (-not $task) { "'$TaskName' is not installed" }
    elseif (-not (Test-OurTask $task)) { "'$TaskName' is a task that this script did not make" }
    else {
      $info = $task | Get-ScheduledTaskInfo
      "'$TaskName': $($task.State), last start $($info.LastRunTime), next $($info.NextRunTime)"
    }
    $run = Get-LastRun
    if (-not $run) { 'WARNING: no finished run is on record' }
    else {
      $age = [DateTimeOffset]::UtcNow - [DateTimeOffset]::Parse($run.time, [Globalization.CultureInfo]::InvariantCulture)
      "Last finished run: $([int]$age.TotalMinutes) minutes ago ($($run.time))"
      if ([Math]::Abs($age.TotalMinutes) -gt 30) { 'WARNING: that is more than 30 minutes ago; it should run every 10' }
      if ($run.error) { "PROBLEM in that run: $($run.error)" }
      "The installed app $(if ($run.installedReady) { 'has' } else { 'does NOT have' }) its build"
      if ($run.pickerWaiting) { 'A new version of the page that opens the builds is waiting until the app has been closed' }
    }
    $state = "$Frontend-work\state.json"
    if (Test-Path -LiteralPath $state) {
      $last = Get-Content -LiteralPath $state -Raw -Encoding UTF8 | ConvertFrom-Json
      "Builds at the last complete run ($($last.time)): $($last.status.ready -join ', ')"
      if ($last.unknown) { "Not ours, left alone in ${Frontend}: $($last.unknown -join ', ')" }
    }
  }
}
