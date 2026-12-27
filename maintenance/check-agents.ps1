param(
  [string]$File,
  [string]$SkillsDir,
  [int]$MaxChars = 12000,
  [int]$WarnChars = 9000
)
# Convenience wrapper: run check-agents.mjs with the bundled DSH Node.
$installDir = if ($env:CREATOR_DSH_DESKTOP_DIR) { $env:CREATOR_DSH_DESKTOP_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness' }
$candidates = @(
  (Join-Path $installDir 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'),
  (Join-Path $env:APPDATA 'nvm\v22.22.3\node.exe'),
  (Join-Path $env:APPDATA 'nvm\v24.22.3\node.exe')
)
$node = $null
foreach ($candidate in $candidates) {
  if (Test-Path -LiteralPath $candidate) { $node = $candidate; break }
}
if (-not $node) {
  $command = Get-Command node -ErrorAction SilentlyContinue
  if ($command) { $node = $command.Source }
}
if (-not $node) {
  Write-Error '找不到可用的 Node；无法运行 check-agents'
  exit 1
}
$cliArgs = @(
  (Join-Path $PSScriptRoot 'check-agents.mjs'),
  '--max-chars', [string]$MaxChars,
  '--warn-chars', [string]$WarnChars
)
if ($File) { $cliArgs += @('--file', $File) }
if ($SkillsDir) { $cliArgs += @('--skills-dir', $SkillsDir) }
& $node @cliArgs
exit $LASTEXITCODE
