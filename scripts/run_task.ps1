param(
    [Parameter(Mandatory = $true)][string]$Task,
    [string]$Workspace = (Get-Location).Path,
    [ValidateSet('claude', 'codex')][string]$Start = 'claude',
    [string[]]$WriteDir = @(),
    [ValidateSet('acceptEdits', 'auto', 'dontAsk', 'manual', 'default', 'plan')][string]$ClaudeMode,
    [double]$Timeout = 0,
    [double]$QuotaThreshold = 0,
    [string]$VerifyManifest,
    [string]$VerifyRoot,
    [switch]$DryRun,
    [switch]$CheckEvidence
)

$runnerArguments = @((Join-Path $PSScriptRoot 'run_task.py'), '--workspace', $Workspace,
    '--task', $Task, '--start', $Start)
foreach ($directory in $WriteDir) { $runnerArguments += @('--write-dir', $directory) }
if ($ClaudeMode) { $runnerArguments += @('--claude-mode', $ClaudeMode) }
if ($Timeout -gt 0) { $runnerArguments += @('--timeout', [string]$Timeout) }
if ($QuotaThreshold -gt 0) {
    $runnerArguments += @('--quota-threshold', $QuotaThreshold.ToString([Globalization.CultureInfo]::InvariantCulture))
}
if ($VerifyManifest) { $runnerArguments += @('--verify-manifest', $VerifyManifest) }
if ($VerifyRoot) { $runnerArguments += @('--verify-root', $VerifyRoot) }
if ($DryRun) { $runnerArguments += '--dry-run' }
if ($CheckEvidence) { $runnerArguments += '--check-evidence' }
& python @runnerArguments
exit $LASTEXITCODE
