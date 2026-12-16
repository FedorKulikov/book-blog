[CmdletBinding()]
param(
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TaskName = 'BookBlog-SMM-Editor'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$Wrapper = Join-Path $PSScriptRoot 'run-editor.ps1'
$Overlay = Join-Path $PSScriptRoot 'smm-headless.patch.yml'
$PowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

# Часовой пояс: MSK (UTC+3) без сезонного сдвига в текущем и следующем году.
$tz = Get-TimeZone
$year = (Get-Date).Year
$offsets = @()
foreach ($y in @($year, ($year + 1))) {
    foreach ($month in @(1, 7)) {
        $stamp = Get-Date -Year $y -Month $month -Day 15 -Hour 12 -Minute 0 -Second 0
        $offsets += [System.TimeZoneInfo]::Local.GetUtcOffset($stamp)
    }
}
$msk = [timespan]::FromHours(3)
$badOffsets = @($offsets | Where-Object { $_ -ne $msk })
if ($tz.Id -ne 'Russian Standard Time' -or $badOffsets.Count -gt 0) {
    Write-Error ('Timezone is not MSK (UTC+3 without seasonal shift): Id=' + $tz.Id + ', offsets=' + (($offsets | ForEach-Object { $_.ToString() }) -join ','))
    exit 1
}
Write-Output ('timezone=' + $tz.Id + ' UTC+3 no seasonal shift ok')

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and -not $Force) {
    Write-Error ('Scheduled task already exists: ' + $TaskName)
    exit 1
}

if (-not (Test-Path -LiteralPath $PowerShell)) { Write-Error ('PowerShell not found: ' + $PowerShell); exit 1 }
if (-not (Test-Path -LiteralPath $Wrapper)) { Write-Error ('Wrapper not found: ' + $Wrapper); exit 1 }

# Безопасный self-test обёртки (без запуска DSH и без создания черновика).
& $PowerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Wrapper -SelfTest
if ($LASTEXITCODE -ne 0) { Write-Error 'Wrapper self-test failed'; exit 1 }

# Безопасная проверка сборки профиля.
$dump = & dsh --profile headless --patch $Overlay --dump-config 2>&1
if ($LASTEXITCODE -ne 0) { Write-Error 'dsh --dump-config failed'; exit 1 }
Write-Output 'dsh --dump-config ok'

$action = New-ScheduledTaskAction -Execute $PowerShell -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f $Wrapper) -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek @('Monday', 'Wednesday', 'Saturday') -At '08:00'
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable:$false -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 0
$description = 'BookBlog SMM: headless editor draft preparation for @bukleb. Mon/Wed/Sat 08:00 MSK, current user, interactive logon only, no missed-run start, limited privileges, no publishing.'

$params = @{
    TaskName = $TaskName
    Action = $action
    Trigger = $trigger
    Principal = $principal
    Settings = $settings
    Description = $description
}
if ($Force) { $params['Force'] = $true }
Register-ScheduledTask @params | Out-Null

$task = Get-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTaskInfo -TaskName $TaskName
[pscustomobject]@{
    TaskName = $task.TaskName
    State = $task.State
    LogonType = $task.Principal.LogonType
    RunLevel = $task.Principal.RunLevel
    UserId = $task.Principal.UserId
    MultipleInstances = $task.Settings.MultipleInstances
    StartWhenAvailable = $task.Settings.StartWhenAvailable
    DaysOfWeek = (($task.Triggers | ForEach-Object { $_.DaysOfWeek }) -join ',')
    StartBoundary = (($task.Triggers | ForEach-Object { $_.StartBoundary }) -join ',')
    NextRunTime = $info.NextRunTime
    LastRunTime = $info.LastRunTime
    LastTaskResult = $info.LastTaskResult
} | Format-List
Write-Output ('task=' + $TaskName + ' registered (not started)')
