# The scheduled tasks that keep a file up to date for the app's window. Windows PowerShell 5.1, no admin. There are two:
#   countersign   the number of waiting admin jobs (countersign.mjs):  Pi=<ssh host> tincan=<ssh host> ...
#   work          branches and what is new to play (work.mjs):         Game=<project folder> ...
#   powershell -ExecutionPolicy Bypass -File watch-task.ps1 install <countersign|work> <name>=<place> ...
#   powershell -ExecutionPolicy Bypass -File watch-task.ps1 status | uninstall <countersign|work>
# It uses the folders that install-task.ps1 made, so run that one first.
param(
  [Parameter(Position = 0)][ValidateSet('install', 'uninstall', 'status')][string]$Action = 'status',
  [Parameter(Position = 1, Mandatory)][ValidateSet('countersign', 'work')][string]$What,
  [Parameter(Position = 2, ValueFromRemainingArguments)][string[]]$Places
)
$ErrorActionPreference = 'Stop'
# The descriptions tell our own tasks from others, so they stay as they are.
$about = @{
  countersign = @{ Name = 'T3 Countersign notice'; Description = 'Counts the admin jobs that wait in Countersign. Made by countersign-task.ps1.'
    Place = '^[A-Za-z0-9][\w.-]{0,30}=[A-Za-z0-9][\w.@-]*$'; Wait = 45 }
  work = @{ Name = 'T3 Work view'; Description = 'Lists branches and what is new to play. Made by watch-task.ps1.'
    Place = '^[A-Za-z0-9][\w .-]{0,30}=[A-Za-z]:\\[^:*?"<>|%]+(?<!\\)$'; Wait = 240 }
}[$What]
$name = $about.Name
$description = $about.Description
$scripts = "$env:LOCALAPPDATA\t3-frontend-pull"
$frontend = "$env:LOCALAPPDATA\t3-frontend"
# T3's server gives the frontend folder to anyone on the network, without a login, so only bare numbers go there.
$place = if ($What -eq 'work') { "$env:USERPROFILE\.t3-work" } else { $frontend }
$numbers = "$place\$What.json"
$program = "$scripts\$What.mjs"
$catchup = "$env:USERPROFILE\.claude\skills\catchup\catchup.py"

$task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($task -and $task.Description -ne $description) { throw "There is another task named '$name' that this script did not make. Nothing was changed" }

switch ($Action) {
  'install' {
    foreach ($folder in $scripts, $frontend) {
      if (-not (Test-Path -LiteralPath "$folder\.t3-frontend")) { throw "$folder is missing: run install-task.ps1 first" }
    }
    if (-not $Places) { throw 'Give at least one <name>=<place>' }
    foreach ($one in $Places) { if ($one -notmatch $about.Place) { throw "Not usable for ${What}: $one" } }
    $first = @()
    if ($What -eq 'work') {
      if (-not (Test-Path -LiteralPath $catchup)) { throw "$catchup is missing: run devkit's install.sh first" }
      if (-not (Select-String -LiteralPath $catchup -SimpleMatch 'add_argument("--json"' -Quiet)) { throw "$catchup is too old to give --json: update devkit first" }
      $first = @($catchup)
    }
    $node = "$env:ProgramFiles\nodejs\node.exe"
    if (-not (Test-Path -LiteralPath $node)) { throw "Node is not at $node" }
    if ($task) { Stop-ScheduledTask -TaskName $name -TaskPath '\' }
    Copy-Item -LiteralPath "$PSScriptRoot\$What.mjs" -Destination $program -Force
    # A run from before ends when it sees a new date on its own file.
    (Get-Item -LiteralPath $program).LastWriteTime = Get-Date
    if (Test-Path -LiteralPath $numbers) { Remove-Item -LiteralPath $numbers }
    $words = ($first + $Places | ForEach-Object { '"' + $_ + '"' }) -join ' '
    # conhost --headless gives node a console without a window.
    $run = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -WorkingDirectory $scripts `
      -Argument "--headless `"$node`" `"$program`" `"$place`" $words"
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    # Every ten minutes too: it does nothing while the program runs, and starts it again if it ended.
    $when = (New-ScheduledTaskTrigger -AtLogOn -User $user),
      (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10))
    $how = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 7
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Description $description -Action $run -Trigger $when -Settings $how -Force | Out-Null
    Start-ScheduledTask -TaskName $name -TaskPath '\'
    $until = (Get-Date).AddSeconds($about.Wait)
    while (-not (Test-Path -LiteralPath $numbers) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
    if (Test-Path -LiteralPath $numbers) { "Installed '$name'. First answer:"; (Get-Content -LiteralPath $numbers -Raw -Encoding UTF8) -replace '(?s)^(.{300}).*', '$1...' }
    else { "Installed '$name', but it has written nothing after $($about.Wait) seconds" }
  }
  'uninstall' {
    if ($task) {
      Stop-ScheduledTask -TaskName $name -TaskPath '\'
      Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
    }
    # Without its file the program ends within a minute, and without the numbers the app shows nothing.
    foreach ($file in $program, $numbers) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file } }
    "Removed '$name'"
  }
  'status' {
    if (-not $task) { "'$name' is not installed"; return }
    "'$name': $($task.State)"
    if (Test-Path -LiteralPath $numbers) { (Get-Content -LiteralPath $numbers -Raw -Encoding UTF8) -replace '(?s)^(.{300}).*', '$1...' } else { 'It has written nothing yet' }
  }
}
