# Source-safety regression runner. Never installs or starts a desktop client.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (!(Test-Path -LiteralPath (Join-Path $root 'docs/windows-safety-candidate.md') -PathType Leaf)) {
  throw 'Expected the source safety checkout. No tests started.'
}
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$pwsh = (Get-Command pwsh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$git = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

function Invoke-Checked([string]$Label, [string]$Executable, [string[]]$Arguments) {
  Write-Host "=== $Label ==="
  & $Executable @Arguments
  $code = $LASTEXITCODE
  if ($code -ne 0) { throw "$Label failed (exit $code)" }
}

function Invoke-NodeSafetySuite([string]$Label, [int]$Expected, [string[]]$Arguments) {
  Write-Host "=== $Label ==="
  $lines = @(& $node @Arguments)
  $code = $LASTEXITCODE
  $lines | ForEach-Object { Write-Host $_ }
  if ($code -ne 0) { throw "$Label failed (exit $code)" }
  foreach ($entry in @(@('tests', $Expected), @('pass', $Expected), @('fail', 0), @('cancelled', 0), @('skipped', 0), @('todo', 0))) {
    $name = [string]$entry[0]
    $expectedCount = [int]$entry[1]
    $matches = @($lines | Where-Object { $_ -match "^# $name [0-9]+$" })
    if ($matches.Count -ne 1 -or $matches[0] -ne "# $name $expectedCount") {
      throw "$Label did not prove $name=$expectedCount; review the report"
    }
  }
}
function Invoke-WindowsSafetySuite {
  Write-Host '=== Windows read-only fixture preflight ==='
  $lines = @(& $pwsh '-NoProfile' '-NonInteractive' '-File' (Join-Path $root 'tools/test-windows-safety.ps1'))
  $code = $LASTEXITCODE
  $lines | ForEach-Object { Write-Host $_ }
  if ($code -ne 0 -or @($lines | Where-Object { $_ -eq '47 safety assertions passed' }).Count -ne 1) {
    throw "Windows fixture preflight did not prove 47 assertions (exit $code)"
  }
}

# The list is intentionally explicit; never invoke the legacy harness, patcher,
# live-profile tests or an installer. This is not the upstream full CI.
$tests = @(
  'tools/test-home.cjs',
  'tools/test-provider-privacy-safety.cjs',
  'tools/safety-diagnostics.test.mjs',
  'tools/test-ui-safety.mjs'
)
$js = @(
  'hub/home.cjs', 'hub/providers.cjs', 'hub/provider-gateway.cjs',
  'hub/providers-ui.js', 'hub/renderer-accounts-submenu.js',
  'integrations/claude-peers/install.mjs',
  'tools/installed-paths.mjs', 'tools/live-log-errors.mjs', 'tools/probe-windows-setup.mjs',
  'tools/test-home.cjs', 'tools/test-claude-peers.mjs',
  'tools/test-provider-privacy-safety.cjs', 'tools/safety-diagnostics.test.mjs', 'tools/test-ui-safety.mjs'
)
$ps = @(
  'install/windows/install.ps1', 'install/windows/uninstall.ps1',
  'install/windows/safety-preflight.ps1', 'tools/test-windows-safety.ps1',
  'tools/run-safety-qa.ps1'
)
$oldNodeOptions = [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
$oldNodePath = [Environment]::GetEnvironmentVariable('NODE_PATH', 'Process')
try {
  [Environment]::SetEnvironmentVariable('NODE_OPTIONS', $null, 'Process')
  [Environment]::SetEnvironmentVariable('NODE_PATH', $null, 'Process')
  Push-Location -LiteralPath $root
  try {
    foreach ($f in @($tests + $js + $ps | Sort-Object -Unique)) {
      if (!(Test-Path -LiteralPath (Join-Path $root $f) -PathType Leaf)) {
        throw "Missing required source-safety file: $f"
      }
    }
    Invoke-NodeSafetySuite 'Selected Node safety tests' 74 (@('--test','--test-reporter=tap','--test-concurrency=1') + $tests)
    Invoke-NodeSafetySuite 'Integration refusal fixtures only' 9 @('--test','--test-reporter=tap','--test-name-pattern=^(installer safety|installer CLI)','tools/test-claude-peers.mjs')
    Invoke-WindowsSafetySuite
    foreach ($f in $js) { Invoke-Checked "JS syntax: $f" $node @('--check',$f) }
    foreach ($f in $ps) {
      $tokens = $null
      $errors = $null
      [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $f), [ref]$tokens, [ref]$errors) | Out-Null
      if ($errors.Count) { throw "PowerShell syntax failed: $f" }
    }
    Write-Host "PowerShell parser: $($ps.Count) files passed"
    Invoke-Checked 'Tracked working diff' $git @('diff','--check','HEAD')
    Invoke-Checked 'Staged diff' $git @('diff','--cached','--check')
  } finally { Pop-Location }
} finally {
  [Environment]::SetEnvironmentVariable('NODE_OPTIONS', $oldNodeOptions, 'Process')
  [Environment]::SetEnvironmentVariable('NODE_PATH', $oldNodePath, 'Process')
}
Write-Host 'PASS: selected source-safety suites. Desktop, live providers, legacy CI and release are NOT tested.'
