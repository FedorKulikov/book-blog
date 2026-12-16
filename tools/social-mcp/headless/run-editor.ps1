[CmdletBinding()]
param(
    [switch]$SelfTest,
    [switch]$SkipGitCheck,
    [switch]$SkipSocksCheck,
    [string]$StateDir = '',
    [string]$OverlayPath = '',
    [string]$LogDir = '',
    [string]$DshCommand = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
if (-not $OverlayPath) { $OverlayPath = Join-Path $PSScriptRoot 'smm-headless.patch.yml' }
if (-not $StateDir) {
    if ($env:SOCIAL_STATE_DIR) { $StateDir = $env:SOCIAL_STATE_DIR }
    else { $StateDir = Join-Path $env:USERPROFILE '.dsh\social' }
}
if (-not $LogDir) { $LogDir = Join-Path $env:LOCALAPPDATA 'book-blog\smm-logs' }

function Protect-LogText {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $result = $Text
    $result = [regex]::Replace($result, '(?i)(TELEGRAM_BOT_TOKEN|POLZA_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_[A-Z_]*API_KEY|API[_-]?KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*\S+', '$1=[redacted]')
    $result = [regex]::Replace($result, '\b\d{6,}:[A-Za-z0-9_-]{20,}\b', '[redacted]')
    $result = [regex]::Replace($result, '\bpza_[A-Za-z0-9_-]{10,}\b', '[redacted]')
    $result = [regex]::Replace($result, '\bsk-[A-Za-z0-9_-]{10,}\b', '[redacted]')
    return $result
}

New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$script:LogFile = Join-Path $LogDir ('editor-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.log')

function Write-Log {
    param([string]$Message, [switch]$NoConsole)
    $safe = Protect-LogText $Message
    $line = '[{0}] {1}' -f (Get-Date).ToString('o'), $safe
    Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
    if (-not $NoConsole) { Write-Output $safe }
}

function Fail {
    param([string]$Message)
    Write-Log ('ERROR: ' + $Message)
    exit 1
}

function Test-TcpPort {
    param([string]$HostName, [int]$Port, [int]$TimeoutMs = 1000)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

Write-Log 'run=start'

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) { Fail 'node not found in PATH' }
$nodeVersion = (& node -p 'process.versions.node').Trim()
if ([version]$nodeVersion -lt [version]'22.19.0') { Fail ('node >=22.19.0 required, found ' + $nodeVersion) }
Write-Log ('check node=' + $nodeVersion + ' ok')

$dshPath = $DshCommand
if (-not $dshPath) {
    $dshCommandInfo = Get-Command dsh -ErrorAction SilentlyContinue
    if (-not $dshCommandInfo) { Fail 'dsh not found in PATH' }
    $dshPath = $dshCommandInfo.Source
} elseif (-not (Test-Path -LiteralPath $dshPath) -and -not (Get-Command $dshPath -ErrorAction SilentlyContinue)) {
    Fail ('dsh command not found: ' + $dshPath)
}
Write-Log 'check dsh=ok'

if (-not $SkipSocksCheck) {
    if (-not (Test-TcpPort '127.0.0.1' 10808 1000)) { Fail 'SOCKS 127.0.0.1:10808 is unavailable' }
    Write-Log 'check socks=127.0.0.1:10808 ok'
} else {
    Write-Log 'check socks=skipped'
}

if (-not (Test-Path -LiteralPath $OverlayPath)) { Fail ('overlay not found: ' + $OverlayPath) }
$overlayText = Get-Content -Raw -LiteralPath $OverlayPath
foreach ($flag in @('SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM')) {
    $pattern = '(?m)^\s*' + [regex]::Escape($flag) + ':\s*[''"]?false[''"]?\s*$'
    if (-not [regex]::IsMatch($overlayText, $pattern)) { Fail ('publish flag is not false: ' + $flag) }
}
Write-Log 'check publish_flags=false ok'

$modePattern = '(?m)^\s*SOCIAL_EDITOR_MODE:\s*[''"]?scheduled[''"]?\s*$'
if (-not [regex]::IsMatch($overlayText, $modePattern)) { Fail 'scheduled editor mode is not enabled in overlay' }
Write-Log 'check editor_mode=scheduled ok'

if (-not $SkipGitCheck) {
    $gitCommand = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCommand) { Fail 'git not found in PATH' }
    $gitStatus = (& git -C $RepoRoot status --porcelain=v1) -join "`n"
    if ($gitStatus.Trim()) { Fail 'working tree is not clean' }
    $branch = (& git -C $RepoRoot rev-parse --abbrev-ref HEAD).Trim()
    Write-Log ('check git=clean branch=' + $branch + ' ok')
} else {
    Write-Log 'check git=skipped'
}

if (-not (Test-Path -LiteralPath $StateDir -PathType Container)) { Fail ('state directory not found: ' + $StateDir) }
Write-Log 'check state_dir=exists ok'

foreach ($lockPath in @((Join-Path $StateDir 'editor\locks\editor'), (Join-Path $StateDir 'locks\draft-state'))) {
    if (Test-Path -LiteralPath $lockPath) { Fail ('state lock exists: ' + $lockPath) }
}
Write-Log 'check locks=free ok'

$sampleSecret = 'TELEGRAM_BOT_TOKEN=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk pza_abcdefghijklmnop'
$redactedSample = Protect-LogText $sampleSecret
if ($redactedSample -match 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk' -or $redactedSample -match 'pza_abcdefghijklmnop') {
    Fail 'log redaction self-test failed'
}
Write-Log 'check redaction=ok'

if ($SelfTest) {
    Write-Log 'selftest=ok'
    exit 0
}

$Prompt = @'
Ты — редактор Telegram-канала @bukleb проекта «Хлеба и букв». Выполни строго один проход и не повторяй вызовы при ошибке.

1. Вызови editor_plan ровно один раз. Если инструмент вернул ошибку или нет темы — остановись.
2. Проверь первоисточник из плана (sourceUrl) и библиографические факты. Используй только подтверждённые факты. Если источник недоступен или факты не подтверждаются — остановись без создания черновика.
3. Подготовь оригинальный короткий Telegram-пост на русском языке. Не копируй чужие заголовки, фрагменты и формулировки; не используй пользовательские тексты обсуждений. В тексте должна быть каноническая ссылка на bukleb.ru. Не выдумывай факты.
4. Вызови draft_create_checked ровно один раз с planId и текстом. Если gate заблокировал создание или результат неопределён — не повторяй вызов, остановись и сообщи причину.
5. При успешном создании вызови draft_show с полученным draftId и напечатай результат целиком.
6. В конце напечатай ровно одну строку:
EDITOR_RESULT {"planId":"<planId>","draftId":"<draftId>","status":"draft"}
Если на любом шаге остановка, напечатай строку EDITOR_STOPPED: <причина>.
Запрещено вызывать publish_draft, draft_mark_published, draft_manual_publish_check, draft_update, draft_create и создавать более одного черновика. Публиковать и отправлять сообщения нельзя.
'@

Write-Log 'dsh_run=start'
$output = & $dshPath --profile headless --patch $OverlayPath $Prompt 2>&1 | Out-String
$exitCode = $LASTEXITCODE
Write-Log ('dsh_exit=' + $exitCode)

$resultMatch = [regex]::Match($output, '(?m)^\s*EDITOR_RESULT\s+(\{.*\})\s*$')
$stoppedMatch = [regex]::Match($output, '(?m)^\s*EDITOR_STOPPED:\s*(.+?)\s*$')

if ($exitCode -ne 0) {
    $reason = 'dsh_exit_' + $exitCode
    if ($stoppedMatch.Success) { $reason = $stoppedMatch.Groups[1].Value }
    $reason = Protect-LogText $reason
    if ($reason.Length -gt 300) { $reason = $reason.Substring(0, 300) }
    $reason = $reason -replace '[\r\n]+', ' '
    Write-Log ('result=error reason=' + $reason)
    exit 1
}

if ($resultMatch.Success) {
    $result = $null
    try { $result = $resultMatch.Groups[1].Value | ConvertFrom-Json } catch { $result = $null }
    $planId = ''
    $draftId = ''
    if ($result) {
        if ($result.PSObject.Properties.Name -contains 'planId') { $planId = [string]$result.planId }
        if ($result.PSObject.Properties.Name -contains 'draftId') { $draftId = [string]$result.draftId }
    }
    if ($planId -match '^[0-9a-fA-F-]{36}$' -and $draftId -match '^[0-9a-fA-F-]{36}$') {
        Write-Log ('result=success planId=' + $planId + ' draftId=' + $draftId)
        exit 0
    }
}

$reason = 'missing_editor_result'
if ($stoppedMatch.Success) { $reason = $stoppedMatch.Groups[1].Value }
$reason = Protect-LogText $reason
if ($reason.Length -gt 300) { $reason = $reason.Substring(0, 300) }
$reason = $reason -replace '[\r\n]+', ' '
Write-Log ('result=error reason=' + $reason)
exit 1
