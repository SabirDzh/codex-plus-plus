# Windows source-only safety candidate.
# The legacy installer modified a closed desktop package and could move
# existing files before validation. This revision does not install or activate
# a modified desktop. Only standalone diagnostics for the original client and
# a read-only path safety report remain available.

[CmdletBinding()]
param(
  [string]$SrcApp = "",
  [string]$DestDir = "$env:LOCALAPPDATA\Programs\CodexPP",
  [string]$DataDir = "$env:LOCALAPPDATA\CodexPP",
  [string]$AppName = "Codex++",
  [switch]$NoDesktopShortcut,
  [switch]$AllowUntestedSource,
  [switch]$SkipClaudePeers,
  [switch]$CheckClient,
  [switch]$OpenClient,
  [switch]$SafetyCheckOnly
)

$ErrorActionPreference = 'Stop'
if ($PSBoundParameters.ContainsKey('CheckClient') -or $PSBoundParameters.ContainsKey('OpenClient')) {
  if (($CheckClient -eq $OpenClient) -or $PSBoundParameters.Count -ne 1) {
    throw 'Use -CheckClient or -OpenClient by itself. Neither is an installation option.'
  }
  # Preserves the standalone diagnostic/explicit activation of the original
  # client. -SafetyCheckOnly never runs this command.
  $mode = if ($OpenClient) { 'Open' } else { 'Check' }
  & (Join-Path $PSScriptRoot 'client.ps1') -Action $mode
  exit $LASTEXITCODE
}

if (-not $SafetyCheckOnly) {
  throw 'Experimental source-only candidate: installation is disabled. Use the original supported client or -SafetyCheckOnly for a non-installing path report. Existing installations, profiles and third-party integrations are left untouched.'
}
if ($AllowUntestedSource) {
  throw '-AllowUntestedSource is unsupported by the source-only candidate.'
}

. (Join-Path $PSScriptRoot 'safety-preflight.ps1')
# An explicit source is required for a meaningful path comparison. Never
# discover or inspect an official package implicitly during this dry run.
New-WindowsSafetyReport -Action install -SrcApp $SrcApp -DestDir $DestDir -DataDir $DataDir -AppName $AppName |
  ConvertTo-Json -Depth 4
