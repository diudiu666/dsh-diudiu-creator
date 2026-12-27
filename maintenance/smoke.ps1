param(
  [string]$Repo = '',
  [string]$ExpectSkills = 'oil-ui,project-shared-memory',
  [int]$TimeoutMs = 180000,
  [switch]$Keep
)
# Convenience wrapper: find a usable Node and run smoke.mjs.
$installDir = if ($env:CREATOR_DSH_DESKTOP_DIR) { $env:CREATOR_DSH_DESKTOP_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness' }
$candidates = @(
  (Join-Path $installDir 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'),
  (Join-Path $env:APPDATA 'nvm\v22.22.3\node.exe'),
  (Join-Path $env:APPDATA 'nvm\v24.22.3\node.exe'),
  (Join-Path $env:APPDATA 'nvm\current\node.exe')
)
$node = $null
foreach ($candidate in $candidates) {
  if (Test-Path -LiteralPath $candidate) {
    $versionText = (& $candidate -v 2>$null | Out-String).Trim()
    if ($versionText -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20) { $node = $candidate; break }
  }
}
if (-not $node) {
  $command = Get-Command node -ErrorAction SilentlyContinue
  if ($command) { $node = $command.Source }
}
if (-not $node) {
  Write-Error '找不到可用的 Node（建议使用 DSH 自带 Node）；无法运行 smoke'
  exit 1
}
$cliArgs = @((Join-Path $PSScriptRoot 'smoke.mjs'))
if (-not [string]::IsNullOrWhiteSpace($Repo)) { $cliArgs += @('--repo', $Repo) }
$cliArgs += @('--expect-skills', $ExpectSkills, '--timeout-ms', [string]$TimeoutMs)
if ($Keep) { $cliArgs += '--keep' }
& $node @cliArgs
exit $LASTEXITCODE
