# Self-tests of the runner's pure checks and benign synthetic process handling.
# Extract only named function definitions; never dot-source the runner itself.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$runner = Join-Path $PSScriptRoot 'run-safety-qa.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($runner, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Runner could not be parsed.' }
$names = @(
  'Assert-QaOrdinaryPath','Assert-QaTrustedTool','New-QaChildStartInfo',
  'ConvertTo-QaLines','Invoke-QaProcess','Assert-QaTap','Assert-QaWindowsSummary',
  'Invoke-QaChecked','Get-QaManifestDigest','Assert-QaNodeStderr'
)
foreach ($name in $names) {
  $defs = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $false))
  if ($defs.Count -ne 1) { throw "Expected one runner function definition: $name" }
  . ([scriptblock]::Create($defs[0].Extent.Text))
}

$passes = 0
function Assert-True([bool]$Condition, [string]$Label) {
  if (!$Condition) { throw "FAIL: $Label" }
  $script:passes++
  Write-Host "PASS: $Label"
}
function Assert-Rejected([scriptblock]$Action, [string]$Reason, [string]$Label) {
  $why = ''
  try { $null = & $Action } catch { $why = $_.Exception.Message }
  Assert-True ($why -match $Reason) $Label
}

$tap = @(
  'TAP version 13', '# Subtest: first', 'ok 1 - first',
  '# Subtest: second', 'ok 2 - second', '1..2',
  '# tests 2', '# suites 0', '# pass 2', '# fail 0',
  '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 3'
)
Assert-QaTap $tap 2
Assert-True $true 'well-formed flat TAP accepted'

$bad = [string[]]$tap.Clone(); $bad[5] = '1..1'
Assert-Rejected { Assert-QaTap $bad 2 } 'header or plan' 'contradictory TAP plan rejected'
Assert-Rejected { Assert-QaTap @('# tests 2','# pass 2','# fail 0','# cancelled 0','# skipped 0','# todo 0') 2 } 'complete TAP' 'summary-only output rejected'
$bad = [string[]]$tap.Clone(); $bad[2] = 'not ok 1 - first'
Assert-Rejected { Assert-QaTap $bad 2 } 'failure or bailout' 'contradictory not-ok record rejected'
$bad = [string[]]$tap.Clone(); $bad[2] += ' # SKIP'
Assert-Rejected { Assert-QaTap $bad 2 } 'passing records' 'skip directive cannot masquerade as a pass'
$bad = [string[]]$tap.Clone(); $bad[2] += ' # TODO'
Assert-Rejected { Assert-QaTap $bad 2 } 'passing records' 'todo directive cannot masquerade as a pass'
$bad = [string[]]$tap.Clone(); $bad[9] = '# fail 1'
Assert-Rejected { Assert-QaTap $bad 2 } 'fail=0' 'nonzero failure summary rejected'
$bad = @($tap | Where-Object { $_ -cne '# cancelled 0' })
Assert-Rejected { Assert-QaTap $bad 2 } 'cancelled=0' 'missing cancellation summary rejected'
$bad = @($tap) + @('# TESTS 2')
Assert-Rejected { Assert-QaTap $bad 2 } 'tests=2' 'duplicate or differently cased summary rejected'
$bad = [string[]]$tap.Clone(); $bad[4] = 'ok 1 - second'
Assert-Rejected { Assert-QaTap $bad 2 } 'passing records' 'duplicate passing record number rejected'
$bad = @($tap) + @('ok 3 - unexpected')
Assert-Rejected { Assert-QaTap $bad 2 } 'passing records' 'record after the plan rejected'
$bad = [string[]]$tap.Clone(); $bad[6] = '# TESTS 2'
Assert-Rejected { Assert-QaTap $bad 2 } 'tests=2' 'noncanonical summary capitalization rejected'
$bad = @($tap) + @('    ok 1 - unexpected nested test')
Assert-Rejected { Assert-QaTap $bad 2 } 'nested TAP' 'unexpected nested report rejected'
$bad = [string[]]$tap.Clone(); $bad[7] = '# suites 9'
Assert-Rejected { Assert-QaTap $bad 2 } 'suites=0' 'contradictory suite summary rejected'
$bad = @($tap) + @('MALFORMED_RAW_OUTPUT')
Assert-Rejected { Assert-QaTap $bad 2 } 'summary tail' 'unexpected raw TAP tail rejected'

$win = @('PASS: synthetic first','PASS: synthetic second','2 safety assertions passed')
Assert-QaWindowsSummary $win 2
Assert-True $true 'exact Windows assertion output accepted'
Assert-Rejected { Assert-QaWindowsSummary @('2 safety assertions passed') 2 } 'exact assertion count' 'Windows summary-only output rejected'
Assert-Rejected { Assert-QaWindowsSummary @('PASS: first','FAIL: second','2 safety assertions passed') 2 } 'unexpected assertion record' 'Windows contradictory failure record rejected'
Assert-Rejected { Assert-QaWindowsSummary @('PASS: first','PASS: first','2 safety assertions passed') 2 } 'duplicate assertion' 'Windows duplicate pass record rejected'

# This constructor is inspected in memory. No process may inherit these
# synthetic canaries. Never log or use inherited values.
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$syntheticHome = Join-Path $root ('.qa-selftest-never-create-' + [Guid]::NewGuid().ToString('N'))
$cmd = Join-Path ([Environment]::GetFolderPath('System')) 'cmd.exe'
$canaries = @('NODE_OPTIONS','NODE_PATH','NODE_V8_COVERAGE','NODE_REDIRECT_WARNINGS','NODE_EXTRA_CA_CERTS','QA_SYNTHETIC_PRIVATE_SENTINEL','GIT_DIR','GIT_WORK_TREE','HTTP_PROXY')
$old = @{}
try {
  foreach ($key in $canaries) {
    $old[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
    [Environment]::SetEnvironmentVariable($key,'synthetic-canary-not-a-real-value','Process')
  }
  $info = New-QaChildStartInfo $cmd @('/d','/c','echo synthetic text') $root $syntheticHome
  $absent = @($canaries | Where-Object { $info.Environment.ContainsKey($_) }).Count -eq 0
  Assert-True $absent 'runtime flags, preload paths, Git overrides and private canary not inherited'
  $homeKeys = @('HOME','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','TMPDIR')
  Assert-True ((@($homeKeys | Where-Object { $info.Environment[$_] -cne $syntheticHome }).Count -eq 0) -and
    $info.Environment['CODEX_HOME'] -ceq (Join-Path $syntheticHome 'engine-home')) 'all child profile and temporary paths point at synthetic home'
  Assert-True ($info.ArgumentList.Count -eq 3 -and $info.ArgumentList[2] -ceq 'echo synthetic text' -and
    !$info.UseShellExecute -and $info.RedirectStandardInput -and $info.RedirectStandardOutput -and $info.RedirectStandardError) 'argument boundaries and independent standard streams preserved'
} finally {
  foreach ($key in $canaries) {
    if ($null -eq $old[$key]) {
      [Environment]::SetEnvironmentVariable($key,[NullString]::Value,'Process')
    } else {
      [Environment]::SetEnvironmentVariable($key,$old[$key],'Process')
    }
  }
}

Assert-Rejected { Assert-QaOrdinaryPath '\\unreachable.invalid\synthetic' 'Directory' } 'explicit local drive' 'UNC path rejected without a filesystem lookup'
Assert-Rejected { Assert-QaOrdinaryPath $runner 'Directory' } 'unexpected type' 'regular file cannot masquerade as a directory'
Assert-True ((Assert-QaOrdinaryPath $runner 'File') -ceq [IO.Path]::GetFullPath($runner)) 'ordinary runner file path accepted'
Assert-Rejected { Assert-QaTrustedTool $runner $root } 'outside the source checkout' 'checkout-local executable refused'
Assert-True ((@(ConvertTo-QaLines "first`r`nsecond`n") -join '|') -ceq 'first|second') 'CRLF and LF output split without corrupting line contents'

# cmd.exe only emits invented output and exits. It does not read a profile,
# touch a file, access a service, or launch any project code.
$info = New-QaChildStartInfo $cmd @('/d','/c','echo stdout-synthetic & echo stderr-synthetic 1>&2 & exit /b 9') $root $syntheticHome
$result = Invoke-QaProcess 'Synthetic child' $info 15
Assert-True ($result.ExitCode -eq 9 -and $result.Stdout.Trim() -ceq 'stdout-synthetic' -and
  $result.Stderr.Trim() -ceq 'stderr-synthetic') 'native child captured exit and both streams, not a stale parent status'
Assert-Rejected { Invoke-QaChecked 'Synthetic child' $cmd @('/d','/c','exit /b 9') 15 } 'failed \(exit 9\)' 'checked child fails closed on nonzero exit'
Assert-True (!(Test-Path -LiteralPath $syntheticHome)) 'synthetic constructor and benign child did not create a profile'

$firstDigest = Get-QaManifestDigest @{ 'b'= '22'; 'a' = '11' }
Assert-True ($firstDigest -ceq (Get-QaManifestDigest @{ 'a'='11'; 'b'='22' })) 'manifest digest is independent of enumeration order'
Assert-True ($firstDigest -cne (Get-QaManifestDigest @{ 'a'='11'; 'b'='23' })) 'manifest digest changes when input content changes'
Assert-QaNodeStderr 'Synthetic' ' '
Assert-True $true 'empty stderr accepted'
Assert-Rejected { Assert-QaNodeStderr 'Synthetic' 'unexpected synthetic output' } 'unexpected stderr' 'unexpected stderr cannot be accepted as PASS'

Write-Host "$passes safety assertions passed"
