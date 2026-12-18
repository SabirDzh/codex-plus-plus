# Windows 10/11 companion for the registered, unmodified Store app.
# Default: read metadata only. Opening a client is always an explicit action.
[CmdletBinding()]
param(
  [ValidateSet('Check','Open')][string]$Action = 'Check',
  [string]$AppId
)
$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$node) { throw 'Node.js is required. Install the project prerequisite (Node.js 22.22 or later).' }
$cliArgs = @((Join-Path $PSScriptRoot 'client.cjs'), $Action.ToLowerInvariant())
if ($PSBoundParameters.ContainsKey('AppId')) { $cliArgs += @('--app-id', $AppId) }
& $node.Source @cliArgs
exit $LASTEXITCODE
