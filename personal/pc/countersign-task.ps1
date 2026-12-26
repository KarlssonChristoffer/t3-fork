# The scheduled task that keeps the number of waiting admin jobs up to date (countersign.mjs). Windows PowerShell 5.1, no admin.
#   powershell -ExecutionPolicy Bypass -File countersign-task.ps1 install Pi=<ssh host> tincan=<ssh host> ...
#   powershell -ExecutionPolicy Bypass -File countersign-task.ps1 status | uninstall
# It uses the folders that install-task.ps1 made, so run that one first.
param(
  [Parameter(Position = 0)][ValidateSet('install', 'uninstall', 'status')][string]$Action = 'status',
  [Parameter(Position = 1, ValueFromRemainingArguments)][string[]]$Machines
)
$ErrorActionPreference = 'Stop'
$name = 'T3 Countersign notice'
$description = 'Counts the admin jobs that wait in Countersign. Made by countersign-task.ps1.'
$scripts = "$env:LOCALAPPDATA\t3-frontend-pull"
$frontend = "$env:LOCALAPPDATA\t3-frontend"
$numbers = "$frontend\countersign.json"
$program = "$scripts\countersign.mjs"

$task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($task -and $task.Description -ne $description) { throw "There is another task named '$name' that this script did not make. Nothing was changed" }

switch ($Action) {
  'install' {
    foreach ($folder in $scripts, $frontend) {
      if (-not (Test-Path -LiteralPath "$folder\.t3-frontend")) { throw "$folder is missing: run install-task.ps1 first" }
    }
    if (-not $Machines) { throw 'Give the machines, such as: Pi=clanker' }
    foreach ($machine in $Machines) { if ($machine -notmatch '^[A-Za-z0-9][\w.-]{0,30}=[A-Za-z0-9][\w.@-]*$') { throw "Not a name and an ssh host: $machine" } }
    $node = "$env:ProgramFiles\nodejs\node.exe"
    if (-not (Test-Path -LiteralPath $node)) { throw "Node is not at $node" }
    if ($task) { Stop-ScheduledTask -TaskName $name -TaskPath '\' }
    Copy-Item -LiteralPath "$PSScriptRoot\countersign.mjs" -Destination $program -Force
    # A run from before ends when it sees a new date on its own file.
    (Get-Item -LiteralPath $program).LastWriteTime = Get-Date
    if (Test-Path -LiteralPath $numbers) { Remove-Item -LiteralPath $numbers }
    # conhost --headless gives node a console without a window.
    $run = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -WorkingDirectory $scripts `
      -Argument "--headless `"$node`" `"$program`" `"$frontend`" $($Machines -join ' ')"
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    # Every ten minutes too: it does nothing while the program runs, and starts it again if it ended.
    $when = (New-ScheduledTaskTrigger -AtLogOn -User $user),
      (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10))
    $how = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 7
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Description $description -Action $run -Trigger $when -Settings $how -Force | Out-Null
    Start-ScheduledTask -TaskName $name -TaskPath '\'
    $until = (Get-Date).AddSeconds(45)
    while (-not (Test-Path -LiteralPath $numbers) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
    if (Test-Path -LiteralPath $numbers) { "Installed '$name'. First answer:"; Get-Content -LiteralPath $numbers -Raw }
    else { "Installed '$name', but it has written nothing after 45 seconds" }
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
    if (Test-Path -LiteralPath $numbers) { Get-Content -LiteralPath $numbers -Raw } else { 'It has written nothing yet' }
  }
}
