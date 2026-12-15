param(
    [Parameter(Mandatory = $true)][string]$Task,
    [string]$Workspace = (Get-Location).Path,
    [ValidateSet('claude', 'codex')][string]$Start = 'claude',
    [string[]]$WriteDir = @(),
    [ValidateSet('acceptEdits', 'auto', 'dontAsk', 'manual', 'default', 'plan')][string]$ClaudeMode,
    [ValidateSet('sandbox', 'auto')][string]$CodexMode,
    [double]$Timeout = 0,
    [double]$QuotaThreshold = 0,
    [string]$VerifyManifest,
    [string]$VerifyRoot,
    [ValidateSet('closed', 'allowed')][string]$CodexNetwork,
    [ValidateSet('closed', 'allowed')][string]$Network,
    [ValidateSet('start', 'headroom')][string]$Order,
    [string]$AgentConfig,
    [switch]$DryRun,
    [switch]$CheckEvidence
)

# Node.js 22.18+ runs the TypeScript sources directly; older versions cannot strip types without flags.
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Node.js 22.18 or later is required; install it and reopen the terminal.' }
$nodeVersion = [version](& $node.Source -p 'process.versions.node')
if ($nodeVersion -lt [version]'22.18.0') { throw "Node.js 22.18 or later is required; found $nodeVersion." }

$runnerArguments = @((Join-Path $PSScriptRoot '..\src\run-task.ts'), '--workspace', $Workspace, '--task', $Task)
# With an agent config, --start only reorders its providers; pass it when given (or when no config is used).
if ($PSBoundParameters.ContainsKey('Start') -or -not $AgentConfig) { $runnerArguments += @('--start', $Start) }
foreach ($directory in $WriteDir) { $runnerArguments += @('--write-dir', $directory) }
if ($ClaudeMode) { $runnerArguments += @('--claude-mode', $ClaudeMode) }
if ($CodexMode) { $runnerArguments += @('--codex-mode', $CodexMode) }
if ($Timeout -gt 0) { $runnerArguments += @('--timeout', [string]$Timeout) }
if ($QuotaThreshold -gt 0) {
    $runnerArguments += @('--quota-threshold', $QuotaThreshold.ToString([Globalization.CultureInfo]::InvariantCulture))
}
if ($VerifyManifest) { $runnerArguments += @('--verify-manifest', $VerifyManifest) }
if ($VerifyRoot) { $runnerArguments += @('--verify-root', $VerifyRoot) }
if ($CodexNetwork) { $runnerArguments += @('--codex-network', $CodexNetwork) }
if ($Network) { $runnerArguments += @('--network', $Network) }
if ($Order) { $runnerArguments += @('--order', $Order) }
if ($AgentConfig) { $runnerArguments += @('--profile', $AgentConfig) }
if ($DryRun) { $runnerArguments += '--dry-run' }
if ($CheckEvidence) { $runnerArguments += '--check-evidence' }
& $node.Source @runnerArguments
exit $LASTEXITCODE
