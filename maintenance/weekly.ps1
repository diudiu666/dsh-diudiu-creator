param(
  [string]$Root = (Join-Path $env:USERPROFILE '.dsh\creator-maintenance'),
  [string]$Repo = '',
  [switch]$LocalOnly,
  [switch]$SkipArchive
)
$ErrorActionPreference = 'Continue'
$logDir = Join-Path $Root 'log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format 'yyyy-MM-dd'
$log = Join-Path $logDir ($stamp + '-weekly.log')
$installDir = if ($env:CREATOR_DSH_DESKTOP_DIR) { $env:CREATOR_DSH_DESKTOP_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness' }

function Write-Log([string]$m) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Output $m
}

function Find-Node20 {
  $candidates = @(
    (Join-Path $installDir 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'),
    (Join-Path $env:APPDATA 'nvm\v22.22.3\node.exe'),
    (Join-Path $env:APPDATA 'nvm\v24.22.3\node.exe'),
    (Join-Path $env:APPDATA 'nvm\current\node.exe')
  )
  foreach ($candidate in $candidates) {
    if (-not (Test-Path -LiteralPath $candidate)) { continue }
    try {
      $versionText = (& $candidate -v 2>$null | Out-String).Trim()
      if ($versionText -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20) { return $candidate }
    } catch {}
  }
  $command = Get-Command node -ErrorAction SilentlyContinue
  if ($command) {
    try {
      $versionText = (& $command.Source -v 2>$null | Out-String).Trim()
      if ($versionText -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20) { return $command.Source }
    } catch {}
  }
  return $null
}

function Send-Notify([string]$Title, [string]$Text) {
  if ($LocalOnly) { return }
  try { & (Join-Path $Root 'notify.ps1') -Title $Title -Text $Text } catch {}
}

Write-Log '=== weekly start ==='

# Candidate repo resolution: -Repo → CREATOR_REPO → repo.txt in the maintenance
# directory (first line, written at install time) → parent when running from
# <repo>/maintenance. No machine-specific path is baked into the template.
if ([string]::IsNullOrWhiteSpace($Repo)) {
  if (-not [string]::IsNullOrWhiteSpace($env:CREATOR_REPO)) {
    $Repo = $env:CREATOR_REPO
  } elseif (Test-Path -LiteralPath (Join-Path $Root 'repo.txt')) {
    $Repo = ((Get-Content -LiteralPath (Join-Path $Root 'repo.txt') -Raw -Encoding UTF8) -split "`r?`n" | Select-Object -First 1).Trim()
  } else {
    $scriptParent = Split-Path $PSScriptRoot -Parent
    if ((Test-Path -LiteralPath (Join-Path $scriptParent 'package.json')) -and (Test-Path -LiteralPath (Join-Path $scriptParent 'cordis.patch.yml'))) {
      $Repo = $scriptParent
    }
  }
}
if ([string]::IsNullOrWhiteSpace($Repo)) {
  Write-Log '找不到仓库路径：请给 weekly.ps1 传 -Repo，或设置 CREATOR_REPO，或在维护目录创建 repo.txt（第一行写仓库绝对路径）。'
  exit 1
}
$Repo = $Repo.Trim()
Write-Log ('repo: ' + $Repo)

# 1) archive this week's sessions (local only, never committed)
if ($SkipArchive) {
  Write-Log 'archive skipped (requested)'
} else {
  try {
    $archiveOut = & (Join-Path $Root 'archive-sessions.ps1')
    Write-Log (($archiveOut | Out-String).Trim())
  } catch {
    Write-Log ('archive failed: ' + $_.Exception.Message)
  }
}

$weekDir = Join-Path $Root ('weeks\' + $stamp)
$digest = Join-Path $weekDir 'index.md'

$node = Find-Node20
if (-not $node) {
  $msg = '找不到 Node >= 20（DSH 自带 Node 与 nvm 都没有），本周跳过漂移检查、smoke 与自动维护。'
  Write-Log $msg
  Send-Notify 'DSH 创造模式 · 周维护跳过' $msg
  exit 1
}
$nodeVersion = (& $node -v 2>$null | Out-String).Trim()
Write-Log ('node: ' + $node + ' (' + $nodeVersion + ')')

# 2) upstream drift check (deterministic; against a fresh shipped web profile)
$driftText = ''
try {
  $env:CREATOR_REPO = $Repo
  $driftText = (& $node (Join-Path $Root 'check-drift.mjs') --repo $Repo 2>&1 | Out-String).Trim()
  $driftCode = $LASTEXITCODE
  Write-Log ('drift (exit=' + $driftCode + '): ' + $driftText)
} catch {
  $driftText = 'drift check failed: ' + $_.Exception.Message
  Write-Log $driftText
}

# 3) behavior smoke for the candidate working tree (disposable DSH_HOME)
$smokeText = ''
$smokeCode = 1
try {
  $smokeText = (& $node (Join-Path $Root 'smoke.mjs') --repo $Repo 2>&1 | Out-String).Trim()
  $smokeCode = $LASTEXITCODE
  Write-Log ('smoke (exit=' + $smokeCode + '): ' + $smokeText)
} catch {
  $smokeText = 'smoke failed: ' + $_.Exception.Message
  Write-Log $smokeText
}
if ($smokeCode -ne 0) {
  $msg = 'smoke 未通过（exit=' + $smokeCode + '），已停止自动修改/发布。日志：' + $log + '，报告：' + (Join-Path $Root 'log\smoke-latest.json')
  Write-Log $msg
  Send-Notify 'DSH 创造模式 · smoke 失败' $msg
  exit 1
}

# 4) always-on rule file audit (informational; independent of the creator repo)
$agentsText = ''
$agentsCode = 1
$agentsScript = Join-Path $Root 'check-agents.mjs'
if (-not (Test-Path -LiteralPath $agentsScript)) { $agentsScript = Join-Path $env:USERPROFILE '.dsh\bin\check-agents.mjs' }
if (Test-Path -LiteralPath $agentsScript) {
  try {
    $agentsText = (& $node $agentsScript 2>&1 | Out-String).Trim()
    $agentsCode = $LASTEXITCODE
    Write-Log ('agents-check (exit=' + $agentsCode + '): ' + $agentsText)
  } catch {
    $agentsText = 'agents check failed: ' + $_.Exception.Message
    Write-Log $agentsText
  }
} else {
  $agentsText = 'check-agents.mjs not found: ' + $agentsScript
  Write-Log $agentsText
}
$agentsNote = ''
if ($agentsCode -ne 0) { $agentsNote = '；注意：AGENTS.md 体检未通过（详见日志）' }

# 5) recent lessons for the maintenance prompt
$lessonsText = ''
try {
  $lessonsText = (& $node (Join-Path $Root 'render-lessons.mjs') 2>&1 | Out-String).Trim()
} catch {
  $lessonsText = 'render-lessons failed: ' + $_.Exception.Message
}

if ($LocalOnly) {
  Write-Log ('local-only run finished: smoke=pass, drift=' + $driftText)
  exit 0
}

# 6) automatic maintenance agent (headless). Needs a DeepSeek API key; account
#    sign-in does not work from headless mode.
$apiKey = $env:DEEPSEEK_API_KEY
if ([string]::IsNullOrWhiteSpace($apiKey)) {
  $keyFile = Join-Path $Root 'deepseek-api-key.txt'
  if (Test-Path -LiteralPath $keyFile) {
    $apiKey = (Get-Content -LiteralPath $keyFile -Raw -Encoding UTF8).Trim()
  }
}
if ([string]::IsNullOrWhiteSpace($apiKey)) {
  $msg = 'DEEPSEEK_API_KEY 未配置（环境变量与 deepseek-api-key.txt 都没有），本周只完成归档、漂移检查、smoke 与 AGENTS 体检；自动维护/发布跳过。'
  Write-Log $msg
  Send-Notify 'DSH 创造模式 · 周维护' ($msg + ' 漂移：' + $driftText + '，归档见 ' + $weekDir + $agentsNote)
  exit 0
}
$env:DEEPSEEK_API_KEY = $apiKey
$env:DSH_PERMISSION_MODE = 'danger-full-access'

$promptPath = Join-Path $Root 'maintenance-prompt.md'
$prompt = Get-Content -LiteralPath $promptPath -Raw -Encoding UTF8
$prompt = $prompt.Replace('{{DATE}}', $stamp)
$prompt = $prompt.Replace('{{REPO}}', $Repo)
$prompt = $prompt.Replace('{{ROOT}}', $Root)
$prompt = $prompt.Replace('{{NODE}}', $node)
$prompt = $prompt.Replace('{{DIGEST}}', $digest)
$prompt = $prompt.Replace('{{DRIFT}}', $driftText)
$prompt = $prompt.Replace('{{SMOKE}}', $smokeText)
$prompt = $prompt.Replace('{{AGENTS}}', $agentsText)
$prompt = $prompt.Replace('{{LESSONS}}', $lessonsText)
if ($prompt -match '\{\{[A-Z_]+\}\}') {
  Write-Log ('maintenance prompt still has unresolved placeholder: ' + $Matches[0])
  exit 1
}
$dsh = Join-Path $installDir 'resources\runtime\cli\bin\dsh.cmd'
$sessionFile = Join-Path $Root 'weekly-session.txt'
Set-Location -LiteralPath $Repo

# Reuse one maintenance session: headless creates a new session per run and
# CLI sessions are not registered to a workspace, so they pile up as "ungrouped".
function Get-MaintenanceSessions {
  $root = Join-Path $env:USERPROFILE '.dsh\sessions'
  if (-not (Test-Path -LiteralPath $root)) { return @() }
  @(Get-ChildItem -LiteralPath $root -Recurse -Directory -Filter 'session-*' -ErrorAction SilentlyContinue)
}

function Invoke-HeadlessMaintenance([string]$SessionId, [string]$PromptText) {
  $cliArgs = @('--profile', 'headless')
  if (-not [string]::IsNullOrWhiteSpace($SessionId)) { $cliArgs += @('--session-id', $SessionId) }
  $cliArgs += '-'
  $out = $PromptText | & $dsh @cliArgs 2>&1 | Out-String
  return [pscustomobject]@{ Output = $out; Code = $LASTEXITCODE }
}

$sid = ''
if (Test-Path -LiteralPath $sessionFile) {
  $sid = (Get-Content -LiteralPath $sessionFile -Raw -Encoding UTF8).Trim()
}
$before = @(Get-MaintenanceSessions | ForEach-Object { $_.FullName })

Write-Log ('running headless maintenance... (session=' + $(if ($sid) { $sid } else { 'new' }) + ')')
$run = Invoke-HeadlessMaintenance $sid $prompt
if ($run.Code -ne 0 -and -not [string]::IsNullOrWhiteSpace($sid)) {
  Write-Log ('复用会话 ' + $sid + ' 失败（exit=' + $run.Code + '），改为新建会话重试一次')
  $run = Invoke-HeadlessMaintenance '' $prompt
}
$headlessOut = $run.Output
$code = $run.Code
Write-Log ('headless exit=' + $code)

$created = @(Get-MaintenanceSessions | Where-Object { $before -notcontains $_.FullName })
if ($created.Count -gt 0) {
  $newest = $created | Sort-Object CreationTime | Select-Object -First 1
  if ($code -eq 0) {
    Set-Content -LiteralPath $sessionFile -Value $newest.Name -Encoding UTF8
    Write-Log ('已记录复用会话 id: ' + $newest.Name)
  } else {
    Write-Log ('本次新建会话 ' + $newest.Name + ' 但 exit=' + $code + '，不记录，下次仍新建')
  }
}
$outFile = Join-Path $logDir ($stamp + '-headless.out.txt')
$headlessOut | Set-Content -Path $outFile -Encoding UTF8
if ($code -eq 0) {
  Send-Notify 'DSH 创造模式 · 周维护完成' ('自动维护已执行，结果见 ' + $outFile + $agentsNote)
} else {
  Send-Notify 'DSH 创造模式 · 周维护失败' ('headless 退出码 ' + $code + '，日志见 ' + $outFile + $agentsNote)
}
