# Isolated source-only safety regression test. No real profile or installer target is used.
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$fixture = Join-Path $PSScriptRoot ('.safety-fixture-' + [Guid]::NewGuid().ToString('N'))
$exeName = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh.exe' } else { 'powershell.exe' }
$engine = Join-Path $PSHOME $exeName
$install = Join-Path $repo 'install\windows\install.ps1'
$uninstall = Join-Path $repo 'install\windows\uninstall.ps1'
$passes = 0
$ownsFixture = $false
$ownedFiles = @()
$ownedDirs = @()
. (Join-Path $repo 'install\windows\safety-preflight.ps1')

function Assert-True([bool]$Condition, [string]$Label) {
  if (-not $Condition) { throw "FAIL: $Label" }
  $script:passes++
  Write-Host "PASS: $Label"
}

function Invoke-FixtureScript([string]$Script, [string[]]$Arguments) {
  # Do not set an execution-policy override. Use normal child process policy.
  # PowerShell 7 can promote a nonzero native exit to an exception; expected
  # failure is asserted by the caller, not by suppressing script errors.
  $oldPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $engine -NoLogo -NoProfile -NonInteractive -File $Script @Arguments 2>&1
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = ($output | Out-String).Trim() }
  } finally { $ErrorActionPreference = $oldPreference }
}

try {
  # Refuse to create a fixture below a reparse point, and record ownership only
  # after creation succeeds. No existing directories are adopted for cleanup.
  if ((Get-SafetyDirectoryStatus $PSScriptRoot 'Test directory') -ne 'existing-unverified') {
    throw 'Test directory does not exist as an ordinary local directory.'
  }
  New-Item -ItemType Directory -Path $fixture | Out-Null
  $ownsFixture = $true
  $source = Join-Path $fixture 'source'
  $dest = Join-Path $fixture 'candidate [literal]'
  $data = Join-Path $fixture 'profile'
  foreach ($p in @($source, $dest, $data)) {
    New-Item -ItemType Directory -Path $p | Out-Null
    $ownedDirs += $p
  }
  # The source is deliberately not an executable application.
  $sourceFile = Join-Path $source 'source.txt'
  $appFile = Join-Path $dest 'never-delete.txt'
  $profileFile = Join-Path $data 'never-change.txt'
  foreach ($p in @($sourceFile, $appFile, $profileFile)) {
    Set-Content -LiteralPath $p -Value 'fixture only' -Encoding UTF8
    $ownedFiles += $p
  }
  $baseline = @{}
  foreach ($p in @($sourceFile, $appFile, $profileFile)) { $baseline[$p] = (Get-FileHash -LiteralPath $p).Hash }

  # The lexical validators are exercised directly; no filesystem API is
  # invoked with reserved console-device names or potential short aliases.
  foreach ($component in @('CONIN$', 'CONOUT$.txt', 'COM0', 'LPT0', 'ALONGF~1', 'ALONGF~1.TXT')) {
    $rejected = $false
    try { $null = ConvertTo-SafetyDirectoryPath (Join-Path $fixture $component) 'Fixture' }
    catch { $rejected = $true }
    Assert-True $rejected "ambiguous device or short alias path rejected: $component"
    $rejected = $false
    try { Assert-SafetyAppName $component }
    catch { $rejected = $true }
    Assert-True $rejected "ambiguous device or short alias AppName rejected: $component"
  }

  $rejected = $false
  try { Assert-SafetyLocalReadyDrive ([IO.DriveType]::Removable) $false 'Fixture' }
  catch { $rejected = $_.Exception.Message -match 'ready' }
  Assert-True $rejected 'unready synthetic local drive rejected'
  $rejected = $false
  try { Assert-SafetyLocalReadyDrive ([IO.DriveType]::Network) $true 'Fixture' }
  catch { $rejected = $_.Exception.Message -match 'local' }
  Assert-True $rejected 'non-local synthetic drive rejected'

  # The engine-home protection is tested lexically against an invented path.
  # Do not inspect the real engine home or change persistent environment state.
  $inheritedHome = $env:CODEX_HOME
  try {
    $env:CODEX_HOME = Join-Path $fixture 'synthetic-engine-home'
    foreach ($target in @($fixture, $env:CODEX_HOME, (Join-Path $env:CODEX_HOME 'nested'))) {
      $rejected = $false
      try { Assert-SafetyNotProtectedTarget $target 'Fixture' }
      catch { $rejected = $_.Exception.Message -match 'protected engine home' }
      Assert-True $rejected 'engine-home target or overlap rejected'
    }
    Assert-SafetyNotProtectedTarget $dest 'Distinct fixture target'
    Assert-True $true 'distinct sibling to synthetic engine home allowed'
    $env:CODEX_HOME = 'relative-engine-home'
    $rejected = $false
    try { Assert-SafetyNotProtectedTarget $dest 'Fixture' }
    catch { $rejected = $_.Exception.Message -match 'identity is unverified' }
    Assert-True $rejected 'ambiguous inherited engine home rejected'
  } finally {
    $env:CODEX_HOME = $inheritedHome
  }

  $baseInstall = @('-SrcApp', $source, '-DestDir', $dest, '-DataDir', $data, '-AppName', 'Fixture Safety')
  $baseUninstall = @('-DestDir', $dest, '-DataDir', $data, '-AppName', 'Fixture Safety')

  # First red check never enters the legacy install body because that script
  # does not recognize -SafetyCheckOnly.
  $result = Invoke-FixtureScript $install (@('-SafetyCheckOnly') + $baseInstall)
  Assert-True ($result.ExitCode -eq 0) "install safety-check exits successfully (got $($result.ExitCode): $($result.Output))"
  $report = $result.Output | ConvertFrom-Json
  Assert-True ($report.mode -eq 'read-only-safety-check' -and $report.mutationsAuthorized -eq $false) 'install output never authorizes changes'
  Assert-True ($report.destination -eq $dest -and $report.profile -eq $data -and $report.thirdPartyIntegration -eq 'not-managed') 'literal paths and disabled integration preserved in report'
  Assert-True ($report.destinationStatus -eq 'existing-unverified' -and $report.pathIdentity -eq 'unverified-lexical-only') 'existing directory is not assumed to be owned or canonically identified'

  $result = Invoke-FixtureScript $uninstall (@('-SafetyCheckOnly') + $baseUninstall)
  Assert-True ($result.ExitCode -eq 0) 'uninstall safety-check exits successfully'
  $report = $result.Output | ConvertFrom-Json
  Assert-True ($report.mode -eq 'read-only-safety-check' -and $report.mutationsAuthorized -eq $false -and $report.profilePolicy -eq 'preserved' -and $report.shortcutPolicy -eq 'preserved') 'uninstall makes preservation explicit'

  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', (Join-Path $source 'nested'), '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'overlap') 'source/destination overlap rejected'
  $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', $dest, '-DataDir', $dest)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'overlap') 'destination/profile overlap rejected'
  $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', $dest, '-DataDir', (Join-Path $dest 'nested'))
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'overlap') 'ancestor overlap rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', ('C:\'), '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0) 'drive root rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', 'relative-path', '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0) 'relative destination rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', (Join-Path $fixture 'wild*card'), '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0) 'wildcard rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', $dest, '-DataDir', $data, '-AppName', '..\other')
  Assert-True ($result.ExitCode -ne 0) 'shortcut path injection rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', $dest, '-DataDir', $data, '-AllowUntestedSource')
  Assert-True ($result.ExitCode -ne 0) 'untested-source flag cannot authorize a dry run'

  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-DestDir', $dest, '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0) 'install safety check requires an explicit source'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', ($dest + '\'), '-DataDir', $data)
  Assert-True ($result.ExitCode -eq 0 -and (($result.Output | ConvertFrom-Json).destination -eq $dest)) 'trailing separator normalized without rewriting path'
  $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', $dest.ToUpperInvariant(), '-DataDir', $dest)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'overlap') 'overlap comparison is case-insensitive'
  $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', $appFile, '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0) 'regular file rejected as destination directory'
  $missing = Join-Path $fixture 'never-create'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', $missing, '-DataDir', $data)
  Assert-True ($result.ExitCode -eq 0 -and (($result.Output | ConvertFrom-Json).destinationStatus -eq 'absent-unverified') -and -not (Test-Path -LiteralPath $missing)) 'absent destination remains absent'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', (Join-Path $fixture 'nested\..\other'), '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0) 'ambiguous parent traversal rejected'
  $result = Invoke-FixtureScript $install (@('-SafetyCheckOnly', '-CheckClient') + $baseInstall)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'by itself') 'standalone original-client check cannot be mixed with fixture options'
  $result = Invoke-FixtureScript $install (@('-SafetyCheckOnly', '-OpenClient') + $baseInstall)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'by itself') 'standalone original-client activation cannot be mixed with fixture options'

  # A junction points only to a synthetic sibling in this fixture. The guarded
  # script must reject its ancestor without discovering any files through it.
  # Remove the link itself (non-recursively) before fixture cleanup.
  $junction = Join-Path $fixture 'junction'
  $ownsJunction = $false
  try {
    New-Item -ItemType Junction -Path $junction -Target $source -ErrorAction Stop | Out-Null
    $ownsJunction = $true
    $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', (Join-Path $junction 'nested'), '-DataDir', $data)
    Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'reparse point') 'junction ancestor rejected'
  } finally {
    if ($ownsJunction) {
      $link = Get-Item -LiteralPath $junction -Force
      if (($link.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0 -or $link.FullName -ne [IO.Path]::GetFullPath($junction)) {
        throw 'Junction fixture cleanup refused because the link identity changed.'
      }
      [IO.Directory]::Delete($junction)
    }
  }

  # Only reached after the guarded entry points above are in place. Both
  # legacy commands must refuse mutation, even for this synthetic fixture.
  $result = Invoke-FixtureScript $install $baseInstall
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'source-only') 'ordinary installation refused'
  $result = Invoke-FixtureScript $uninstall $baseUninstall
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'source-only') 'ordinary uninstallation refused'

  foreach ($p in @($sourceFile, $appFile, $profileFile)) {
    Assert-True ((Test-Path -LiteralPath $p -PathType Leaf) -and ((Get-FileHash -LiteralPath $p).Hash -eq $baseline[$p])) "fixture preserved: $(Split-Path -Leaf $p)"
  }
  Write-Host "$passes safety assertions passed"
} finally {
  if ($ownsFixture) {
    $actual = (Resolve-Path -LiteralPath $fixture).Path
    $expected = [IO.Path]::GetFullPath($fixture)
    $tools = (Resolve-Path -LiteralPath $PSScriptRoot).Path.TrimEnd('\') + '\'
    if (-not [string]::Equals($actual, $expected, [StringComparison]::OrdinalIgnoreCase) -or
        -not $actual.StartsWith($tools, [StringComparison]::OrdinalIgnoreCase) -or
        (Split-Path -Leaf $actual) -notmatch '^\.safety-fixture-[a-f0-9]{32}$' -or
        (Get-SafetyDirectoryStatus $actual 'Fixture cleanup directory') -ne 'existing-unverified') {
      throw 'Fixture cleanup refused because the path identity changed.'
    }

    # Validate the direct children of each known directory before deleting
    # anything. Never enumerate or delete through an unexpected link, and
    # leave unexpected contents untouched for manual investigation.
    $known = @($ownedFiles) + @($ownedDirs)
    foreach ($dir in @($actual) + @($ownedDirs)) {
      if ((Get-SafetyDirectoryStatus $dir 'Fixture cleanup directory') -ne 'existing-unverified') {
        throw 'Fixture cleanup refused because an owned directory changed.'
      }
      foreach ($child in @(Get-ChildItem -LiteralPath $dir -Force)) {
        if ($child.FullName -cnotin $known -or
            ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
            ($child.PSIsContainer -ne ($child.FullName -cin $ownedDirs))) {
          throw 'Fixture cleanup refused because an unexpected entry was found.'
        }
      }
    }

    # All removals are explicit and non-recursive. If a directory has gained
    # new contents, the directory deletion fails rather than removing them.
    foreach ($file in $ownedFiles) {
      if (Test-Path -LiteralPath $file -PathType Leaf) { [IO.File]::Delete($file) }
    }
    foreach ($dir in $ownedDirs) { [IO.Directory]::Delete($dir, $false) }
    [IO.Directory]::Delete($actual, $false)
  }
}
