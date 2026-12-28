# Windows source-only safety candidate.
# Existing versions do not give a reliable installation ownership manifest.
# The former recursive removal could delete user-selected directories and
# unrelated shortcuts. Until ownership can be established, this entry point
# refuses mutation and offers only a read-only report.

[CmdletBinding()]
param(
  [string]$DestDir = "$env:LOCALAPPDATA\Programs\CodexPP",
  [string]$DataDir = "$env:LOCALAPPDATA\CodexPP",
  [string]$AppName = "Codex++",
  [switch]$KeepClaudePeers,
  [switch]$SafetyCheckOnly
)

$ErrorActionPreference = 'Stop'
if (-not $SafetyCheckOnly) {
  throw 'Experimental source-only candidate: automatic uninstallation is disabled because directory and shortcut ownership is unverified. Existing installations, profiles, shortcuts and third-party integrations are preserved. Use -SafetyCheckOnly for a read-only report.'
}

. (Join-Path $PSScriptRoot 'safety-preflight.ps1')
New-WindowsSafetyReport -Action uninstall -DestDir $DestDir -DataDir $DataDir -AppName $AppName |
  ConvertTo-Json -Depth 4
