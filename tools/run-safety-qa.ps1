# Source-safety regression runner. Never installs or starts a desktop client.
[CmdletBinding()]
param(
  # Use only after reviewing the entire local diff. Default (and CI) requires a
  # clean Git checkout. All required inputs must be tracked even with this switch.
  [switch]$ReviewedWorkingTree,
  [string]$ExpectedCommit
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or $PSVersionTable.PSVersion -lt [version]"7.2.0") {
  throw 'The source safety runner requires PowerShell 7.2+ on Windows.'
}

function Assert-QaOrdinaryPath([string]$Path, [ValidateSet('Directory','File')][string]$Kind) {
  if ([string]::IsNullOrWhiteSpace($Path) -or $Path -notmatch '^[A-Za-z]:[\\/]') {
    throw 'QA path must be an explicit local drive path.'
  }
  $full = [IO.Path]::GetFullPath($Path)
  $drivePath = [IO.Path]::GetPathRoot($full)
  $drive = [IO.DriveInfo]::new($drivePath)
  if ($drive.DriveType -notin @([IO.DriveType]::Fixed, [IO.DriveType]::Removable, [IO.DriveType]::Ram) -or !$drive.IsReady) {
    throw 'QA path must be on an available local drive.'
  }
  # Never discover or traverse a child through a link. Check each ancestor in
  # order, then the leaf. This is not an atomic filesystem sandbox.
  # Use the OS filesystem, not a caller-shadowable PowerShell drive.
  $current = $drivePath
  $attributes = [IO.File]::GetAttributes($current)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'QA path contains a reparse point.' }
  foreach ($part in @($full.Substring($drivePath.Length).Split('\', [StringSplitOptions]::RemoveEmptyEntries))) {
    if ($part.EndsWith('.') -or $part.EndsWith(' ') -or $part -match '^[^ .~]{1,6}~[0-9]+(\.[^ .~]{1,3})?$') {
      throw 'QA path contains an ambiguous name.'
    }
    $current = [IO.Path]::Combine($current, $part)
    $attributes = [IO.File]::GetAttributes($current)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'QA path contains a reparse point.'
    }
    if ($current -ne $full -and !($attributes -band [IO.FileAttributes]::Directory)) {
      throw 'QA ancestor is not a directory.'
    }
  }
  if ([bool]($attributes -band [IO.FileAttributes]::Directory) -ne ($Kind -eq 'Directory')) {
    throw 'QA path has an unexpected type.'
  }
  return $full
}

function Get-QaInputHash([string]$Path) {
  $full = Assert-QaOrdinaryPath $Path 'File'
  $stream = [IO.File]::Open($full, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try { return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) }
  finally { $stream.Dispose() }
}

function Get-QaManifestDigest([hashtable]$Hashes) {
  [string[]]$names = @($Hashes.Keys)
  [Array]::Sort($names,[StringComparer]::Ordinal)
  $manifest = ($names | ForEach-Object { "${_}:$($Hashes[$_])" }) -join "`n"
  return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($manifest)))
}
function Assert-QaNodeStderr([string]$Label,[string]$Stderr) {
  if (![string]::IsNullOrWhiteSpace($Stderr)) { throw "$Label emitted unexpected stderr." }
}

function New-QaOwnedDirectory([string]$Path) {
  if ([IO.Directory]::Exists($Path) -or [IO.File]::Exists($Path)) { throw 'Synthetic directory already exists.' }
  # New-Item without Force refuses an existing directory. Qualify the provider
  # explicitly rather than resolving a mutable caller PSDrive.
  $created = New-Item -ItemType Directory -Path ('FileSystem::' + $Path) -ErrorAction Stop
  if (![string]::Equals($created.FullName, $Path, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Synthetic directory was created at an unexpected path.'
  }
  $actual = Assert-QaOrdinaryPath $Path 'Directory'
  return [IO.Directory]::GetCreationTimeUtc($actual).Ticks
}

function Assert-QaNoUnexpectedFixtures([string]$Root, [string]$ActiveHome = '') {
  foreach ($dir in @($Root, [IO.Path]::Combine($Root, 'tools'))) {
    $actual = Assert-QaOrdinaryPath $dir 'Directory'
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($actual)) {
      if ([IO.Path]::GetFileName($entry) -match '^\.(safety-runner-fixture-|safety-config-fixture-|home-safety-fixture-|safety-diagnostics-test-|safety-fixture-)' -and
          ![string]::Equals($entry, $ActiveHome, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'A previous or unexpected synthetic fixture is present; preserve it for investigation.'
      }
    }
  }
}

function Assert-QaTrustedTool([string]$Executable, [string]$Root) {
  $full = Assert-QaOrdinaryPath $Executable 'File'
  if ($full.StartsWith($Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'QA tools must be installed outside the source checkout.'
  }
  return $full
}

function New-QaChildStartInfo([string]$Executable, [string[]]$Arguments, [string]$WorkingDirectory, [string]$SyntheticHome) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $Executable
  $info.WorkingDirectory = $WorkingDirectory
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.RedirectStandardInput = $true
  $info.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
  $info.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
  foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }

  # Build the child environment, not a denylist of some potentially unsafe
  # inherited variables. In particular do not inherit NODE_*, Git overrides,
  # credential/config variables, proxy variables, or actual profile paths.
  $info.Environment.Clear()
  $windows = [Environment]::GetFolderPath('Windows')
  $system32 = [Environment]::GetFolderPath('System')
  if (!$windows -or !$system32) { throw 'Unable to determine required Windows system directories.' }
  $info.Environment['SystemRoot'] = $windows
  $info.Environment['WINDIR'] = $windows
  $info.Environment['SystemDrive'] = [IO.Path]::GetPathRoot($windows).TrimEnd('\')
  $info.Environment['ComSpec'] = [IO.Path]::Combine($system32,'cmd.exe')
  $info.Environment['PATH'] = ([IO.Path]::GetDirectoryName($Executable), $system32, $windows) -join ';'
  $info.Environment['PATHEXT'] = '.COM;.EXE;.BAT;.CMD'
  foreach ($key in @('HOME','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','TMPDIR')) {
    $info.Environment[$key] = $SyntheticHome
  }
  $info.Environment['HOMEDRIVE'] = [IO.Path]::GetPathRoot($SyntheticHome).TrimEnd('\')
  $info.Environment['HOMEPATH'] = $SyntheticHome.Substring($info.Environment['HOMEDRIVE'].Length)
  $info.Environment['CODEX_HOME'] = [IO.Path]::Combine($SyntheticHome,'engine-home')

  $info.Environment['NO_COLOR'] = '1'
  $info.Environment['PSModulePath'] = [IO.Path]::Combine($PSHOME,'Modules')
  $info.Environment['POWERSHELL_TELEMETRY_OPTOUT'] = '1'
  $info.Environment['POWERSHELL_UPDATECHECK'] = 'Off'
  $info.Environment['PSModuleAnalysisCachePath'] = [IO.Path]::Combine($SyntheticHome,'qa-module-cache')
  $info.Environment['GIT_CONFIG_NOSYSTEM'] = '1'
  $info.Environment['GIT_CONFIG_GLOBAL'] = [IO.Path]::Combine($SyntheticHome,'qa-no-global-gitconfig')
  $info.Environment['GIT_OPTIONAL_LOCKS'] = '0'
  $info.Environment['GIT_TERMINAL_PROMPT'] = '0'
  return $info
}

function ConvertTo-QaLines([string]$Output) {
  if (!$Output.Length) { return @() }
  return @($Output.TrimEnd([char[]]"`r`n") -split '\r?\n')
}

function Invoke-QaProcess([string]$Label, [Diagnostics.ProcessStartInfo]$StartInfo, [int]$TimeoutSeconds = 120) {
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $StartInfo
  try {
    if (!$process.Start()) { throw "$Label did not start." }
    $process.StandardInput.Close()
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit($TimeoutSeconds * 1000)) {
      $process.Kill($true)
      $null = $process.WaitForExit(10000)
      throw "$Label timed out; child process terminated."
    }
    if (!$stdout.Wait(10000) -or !$stderr.Wait(10000)) {
      throw "$Label output did not close."
    }
    return [pscustomobject]@{ ExitCode = $process.ExitCode; Stdout = $stdout.Result; Stderr = $stderr.Result }
  } finally { $process.Dispose() }
}

function Assert-QaTap([string[]]$Lines, [int]$Expected) {
  if ($Expected -lt 1 -or $Lines.Count -lt 8 -or $Lines[0] -cne 'TAP version 13') {
    throw 'Expected a complete TAP version 13 report.'
  }
  $headerCount = @($Lines | Where-Object { $_ -match '^TAP version\b' }).Count
  $plans = @($Lines | Where-Object { $_ -match '^1\.\.' })
  if ($headerCount -ne 1 -or $plans.Count -ne 1 -or $plans[0] -cne "1..$Expected") {
    throw 'TAP header or plan does not prove the expected test count.'
  }
  $planIndex = [Array]::IndexOf($Lines, "1..$Expected")
  $records = 0
  for ($i = 1; $i -lt $Lines.Count; $i++) {
    $line = $Lines[$i]
    if ($line -match '^\s*(not ok\b|bail out!)') { throw 'TAP contains a failure or bailout record.' }
    if ($line -match '^ok\b') {
      if ($i -gt $planIndex -or $line -cnotmatch '^ok ([1-9][0-9]*) - \S.*$' -or
          [int]$Matches[1] -ne ($records + 1) -or $line -match '\s+#\s*(skip|todo)\b') {
        throw 'TAP passing records are malformed, skipped, out of order, or contradict the plan.'
      }
      $records++
    } elseif ($line -match '^\s+ok\b') {
      throw 'Unexpected nested TAP result; this runner requires flat selected suites.'
    } elseif ($i -lt $planIndex -and $line -cnotmatch '^(# |  )') {
      throw 'Unexpected raw TAP output before the plan.'
    }
  }
  if ($records -ne $Expected) { throw 'TAP passing record count does not match the plan.' }

  foreach ($entry in @(@('tests', $Expected), @('suites', 0), @('pass', $Expected), @('fail', 0), @('cancelled', 0), @('skipped', 0), @('todo', 0))) {
    $name = [string]$entry[0]
    $count = [int]$entry[1]
    $indices = @(for ($i = 0; $i -lt $Lines.Count; $i++) {
      if ($Lines[$i] -match "^# $name\b") { $i }
    })
    if ($indices.Count -ne 1 -or $indices[0] -lt $planIndex -or $Lines[$indices[0]] -cne "# $name $count") {
      throw "TAP does not prove $name=$count."
    }
  }
  if ($Lines.Count - $planIndex - 1 -ne 8 -or $Lines[-1] -cnotmatch '^# duration_ms [0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?$') {
    throw 'TAP summary tail contains unexpected output.'
  }
}

function Assert-QaWindowsSummary([string[]]$Lines, [int]$Expected) {
  if ($Expected -lt 1 -or $Lines.Count -ne ($Expected + 1) -or $Lines[-1] -cne "$Expected safety assertions passed") {
    throw 'Windows fixture did not prove its exact assertion count.'
  }
  $unique = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  for ($i = 0; $i -lt $Expected; $i++) {
    if ($Lines[$i] -cnotmatch '^PASS: \S.*$') {
      throw 'Windows fixture output contains an unexpected assertion record.'
    }
    if (!$unique.Add($Lines[$i])) { throw 'Windows fixture contains a duplicate assertion record.' }
  }
}

function Invoke-QaChecked([string]$Label, [string]$Executable, [string[]]$Arguments, [int]$TimeoutSeconds = 120) {
  $startInfo = New-QaChildStartInfo $Executable $Arguments $root $syntheticHome
  $result = Invoke-QaProcess $Label $startInfo $TimeoutSeconds
  if ($result.ExitCode -ne 0) {
    # Test output is restricted to reviewed synthetic suites. Do not print
    # inherited environments, raw provider/network stderr or Git config.
    throw "$Label failed (exit $($result.ExitCode))."
  }
  return $result
}

function Invoke-QaPowerShellSuite([string]$Label, [string]$Script) {
  $path = Assert-QaOrdinaryPath $Script 'File'
  # PowerShell itself prepends default module search paths during startup,
  # even with NoProfile. Reset to the trusted installation's modules before
  # invoking the reviewed script; keep the script path out of command text.
  $bootstrap = '$env:PSModulePath = [IO.Path]::Combine($PSHOME, "Modules"); & $env:CODEXPP_QA_SELECTED_SCRIPT'
  $startInfo = New-QaChildStartInfo $pwsh @('-NoLogo','-NoProfile','-NonInteractive','-Command',$bootstrap) $root $syntheticHome
  $startInfo.Environment['CODEXPP_QA_SELECTED_SCRIPT'] = $path
  $result = Invoke-QaProcess $Label $startInfo 240
  if ($result.ExitCode -ne 0) { throw "$Label failed (exit $($result.ExitCode))." }
  return $result
}

function Invoke-QaGit([string]$Label, [string[]]$Arguments) {
  return Invoke-QaChecked $Label $git (@('-c','core.autocrlf=true','-c','core.whitespace=blank-at-eol,blank-at-eof,space-before-tab,cr-at-eol','-c','core.fsmonitor=false','-c','core.untrackedCache=false','-c',('core.hooksPath=' + ([IO.Path]::Combine($syntheticHome,'qa-no-git-hooks'))),'-C',$root) + $Arguments) 30
}

# The script and tool binaries are assumed to be deliberately selected, trusted
# local code. Verify the ordinary local checkout and declared inputs before
# starting any suite, even when the reviewed-working-tree option is used.
$root = Assert-QaOrdinaryPath ([IO.Path]::Combine($PSScriptRoot,'..')) 'Directory'
$null = Assert-QaOrdinaryPath ([IO.Path]::Combine($root,'.git')) 'Directory'
$null = Assert-QaOrdinaryPath ([IO.Path]::Combine($root,'.git','config')) 'File'
$null = Assert-QaOrdinaryPath ([IO.Path]::Combine($root,'.git','HEAD')) 'File'
$node = Assert-QaTrustedTool ((Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source) $root
$pwsh = Assert-QaTrustedTool ([IO.Path]::Combine($PSHOME,'pwsh.exe')) $root
$git = Assert-QaTrustedTool ((Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source) $root

# Keep each suite independently counted. Do not select tests from a mixed legacy
# file by a name pattern: its top-level code would still run.
$suites = @(
  @{ File = 'tools/test-home.cjs'; Count = 44 }
  @{ File = 'tools/test-provider-privacy-safety.cjs'; Count = 32 }
  @{ File = 'tools/safety-diagnostics.test.mjs'; Count = 21 }
  @{ File = 'tools/test-ui-safety.mjs'; Count = 27 }
  @{ File = 'tools/test-integration-refusal.mjs'; Count = 11 }
  @{ File = 'tools/test-source-only-entrypoints.mjs'; Count = 11 }
)
$windowsAssertions = 77
$runnerAssertions = 34
$js = @(
  'hub/home.cjs', 'hub/providers.cjs', 'hub/provider-gateway.cjs', 'hub/provider-main.cjs',
  'hub/providers-ui.js', 'hub/renderer-accounts-submenu.js',
  'integrations/claude-peers/install.mjs',
  'tools/installed-paths.mjs', 'tools/live-log-errors.mjs', 'tools/probe-windows-setup.mjs',
  'hub/main.cjs', 'patch/apply.mjs', 'tools/add-account.mjs', 'tools/capture-web-engine-wire.mjs', 'hub/provider-registry.cjs'
) + @($suites | ForEach-Object { $_.File })
$ps = @(
  'install/windows/install.ps1', 'install/windows/uninstall.ps1',
  'install/windows/safety-preflight.ps1', 'tools/test-windows-safety.ps1',
  'tools/run-safety-qa.ps1', 'tools/test-safety-qa-runner.ps1'
)
$required = @($js + $ps + @(
  'docs/windows-safety-candidate.md', '.github/workflows/ci.yml', 'patch/owl-renderer.mjs',
  'hub/providers.html', 'hub/providers.css', 'README.md', 'Install.command',
  'install/mac/install.sh', 'install/mac/download-release.sh', 'install/mac/quick.sh',
  'tools/release-mac.sh', 'tools/package-mac-friend.sh'
) | Sort-Object -Unique)
$inputHashes = @{}
foreach ($f in $required) {
  $p = Assert-QaOrdinaryPath ([IO.Path]::Combine($root,$f)) 'File'
  $inputHashes[$f] = Get-QaInputHash $p
}

# Before creating an isolation directory, Git is called only with read-only
# operations and a synthetic, not-yet-existing home inside the verified root.
$syntheticHome = [IO.Path]::Combine($root,('.safety-runner-fixture-' + [Guid]::NewGuid().ToString('N')))
$gitRoot = (Invoke-QaGit 'Git checkout identity' @('rev-parse','--show-toplevel')).Stdout.Trim()
$gitRoot = Assert-QaOrdinaryPath $gitRoot 'Directory'
if (![string]::Equals($gitRoot, $root, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The selected source is not the root of its Git checkout.'
}
$head = (Invoke-QaGit 'Git commit identity' @('rev-parse','HEAD')).Stdout.Trim()
if ($head -cnotmatch '^[a-f0-9]{40}([a-f0-9]{24})?$' -or
    ($ExpectedCommit -and ![string]::Equals($ExpectedCommit, $head, [StringComparison]::OrdinalIgnoreCase))) {
  throw 'The source commit does not match the expected checkout.'
}
$null = Invoke-QaGit 'Tracked safety input manifest' (@('ls-files','--error-unmatch','--') + $required)
$flags = @(ConvertTo-QaLines (Invoke-QaGit 'Safety input index state' (@('ls-files','-v','--') + $required)).Stdout)
if ($flags.Count -ne $required.Count -or @($flags | Where-Object { $_ -cnotmatch '^H ' }).Count) {
  throw 'Required safety inputs are unmerged, hidden, or not normal tracked files.'
}
$indexState = (Invoke-QaGit 'Safety input index identity' (@('ls-files','--stage','--') + $required)).Stdout
$status = (Invoke-QaGit 'Working tree state' @('status','--porcelain=v1','--untracked-files=all','--ignore-submodules=all')).Stdout
if ($status.Trim().Length -and !$ReviewedWorkingTree) {
  throw 'The checkout has changes. Review the entire diff before explicitly running with -ReviewedWorkingTree.'
}
Write-Host "Checked Git source: $head (reviewed working-tree override: $([bool]$ReviewedWorkingTree))"
Write-Host "Selected worktree input SHA256: $(Get-QaManifestDigest $inputHashes)"
Assert-QaNoUnexpectedFixtures $root
$ownedDirectories = [ordered]@{}
# PowerShell may write its synthetic startup profile data even with NoProfile.
# Pre-create and own these exact cache directory paths. No arbitrary recursive
# cleanup is permitted, including for unexpected cache names.
$cacheDirectory = [IO.Path]::Combine($syntheticHome,'AppData','Local','Microsoft','PowerShell')
$cacheDirectories = @(
  $syntheticHome,
  [IO.Path]::Combine($syntheticHome,'AppData'),
  [IO.Path]::Combine($syntheticHome,'AppData','Local'),
  [IO.Path]::Combine($syntheticHome,'AppData','Local','Microsoft'),
  $cacheDirectory
)
$knownFiles = @(
  [IO.Path]::Combine($syntheticHome,'qa-module-cache'),
  [IO.Path]::Combine($cacheDirectory,'StartupProfileData-NonInteractive')
)
try {
  foreach ($dir in $cacheDirectories) {
    $ownedDirectories[$dir] = New-QaOwnedDirectory $dir
  }

  $nodeVersion = (Invoke-QaChecked 'Node version' $node @('--version') 15).Stdout.Trim()
  if ($nodeVersion -cnotmatch '^v([0-9]+\.[0-9]+\.[0-9]+)$' -or [version]$Matches[1] -lt [version]'22.22.0') {
    throw 'Node 22.22.0 or newer is required for the selected fixtures.'
  }
  Write-Host "Tools: Node $nodeVersion / PowerShell $($PSVersionTable.PSVersion)"
  foreach ($suite in $suites) {
    $label = "Node safety suite: $($suite.File)"
    Write-Host "=== $label ==="
    $result = Invoke-QaChecked $label $node @('--test','--test-reporter=tap','--test-concurrency=1','--test-timeout=30000',$suite.File)
    $lines = @(ConvertTo-QaLines $result.Stdout)
    Assert-QaTap $lines $suite.Count
    Assert-QaNodeStderr $label $result.Stderr
    Write-Host "PASS: $($suite.Count) selected tests, zero failed/cancelled/skipped/todo."
  }
  foreach ($suite in @(
    @{ File = 'tools/test-windows-safety.ps1'; Count = $windowsAssertions; Label = 'Windows synthetic preflight' },
    @{ File = 'tools/test-safety-qa-runner.ps1'; Count = $runnerAssertions; Label = 'Runner synthetic report and environment checks' }
  )) {
    Write-Host "=== $($suite.Label) ==="
    $result = Invoke-QaPowerShellSuite $suite.Label ([IO.Path]::Combine($root,$suite.File))
    if ($result.Stderr.Trim().Length) { throw "$($suite.Label) emitted unexpected stderr." }
    Assert-QaWindowsSummary @(ConvertTo-QaLines $result.Stdout) $suite.Count
    Write-Host "PASS: $($suite.Count) assertions."
  }

  foreach ($f in $js) { $null = Invoke-QaChecked "JS syntax: $f" $node @('--check',$f) 30 }
  foreach ($f in $ps) {
    $tokens = $null; $errors = $null
    [Management.Automation.Language.Parser]::ParseFile(([IO.Path]::Combine($root,$f)), [ref]$tokens, [ref]$errors) | Out-Null
    if ($errors.Count) { throw "PowerShell syntax failed: $f" }
  }
  Write-Host "Syntax: $($js.Count) JS / $($ps.Count) PowerShell files passed"
  $null = Invoke-QaGit 'Tracked working diff' @('diff','--no-ext-diff','--no-textconv','--check','HEAD')
  $null = Invoke-QaGit 'Staged diff' @('diff','--no-ext-diff','--no-textconv','--cached','--check')
  foreach ($f in $required) {
    $p = Assert-QaOrdinaryPath ([IO.Path]::Combine($root,$f)) 'File'
    if ((Get-QaInputHash $p) -cne $inputHashes[$f]) {
      throw "Safety input changed during the run: $f"
    }
  }
  Assert-QaNoUnexpectedFixtures $root $syntheticHome
} finally {
  if ($ownedDirectories.Count) {
    $actual = Assert-QaOrdinaryPath $syntheticHome 'Directory'
    if (![string]::Equals($actual, $syntheticHome, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetDirectoryName($actual) -cne $root -or
        [IO.Path]::GetFileName($actual) -cnotmatch '^\.safety-runner-fixture-[a-f0-9]{32}$') {
      throw 'Runner synthetic-home cleanup refused an unexpected path.'
    }
    $dirs = @($ownedDirectories.Keys)
    # Check all created directory paths, recorded creation timestamps and
    # exact child inventory before deleting anything. This mitigates observable
    # substitutions, but does not promise atomic hostile-race protection.
    foreach ($dir in $dirs) {
      $null = Assert-QaOrdinaryPath $dir 'Directory'
      if ([IO.Directory]::GetCreationTimeUtc($dir).Ticks -ne $ownedDirectories[$dir]) {
        throw 'Runner synthetic-home cleanup refused a changed directory.'
      }
      foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
        $attrs = [IO.File]::GetAttributes($entry)
        if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
            ($entry -cnotin $dirs -and $entry -cnotin $knownFiles) -or
            [bool]($attrs -band [IO.FileAttributes]::Directory) -ne ($entry -cin $dirs)) {
          throw 'Runner synthetic-home cleanup refused unexpected contents; preserve for investigation.'
        }
      }
    }
    foreach ($file in $knownFiles) {
      if ([IO.File]::Exists($file)) { [IO.File]::Delete((Assert-QaOrdinaryPath $file 'File')) }
    }
    for ($i = $dirs.Count - 1; $i -ge 0; $i--) { [IO.Directory]::Delete($dirs[$i], $false) }
  }
}
if ((Invoke-QaGit 'Final Git commit identity' @('rev-parse','HEAD')).Stdout.Trim() -cne $head -or
    (Invoke-QaGit 'Final safety input index identity' (@('ls-files','--stage','--') + $required)).Stdout -cne $indexState -or
    (Invoke-QaGit 'Final working-tree state' @('status','--porcelain=v1','--untracked-files=all','--ignore-submodules=all')).Stdout -cne $status) {
  throw 'Git checkout state changed during the QA run.'
}
Write-Host 'PASS: selected source-safety suites. Desktop, live providers, legacy CI and release are NOT tested.'
