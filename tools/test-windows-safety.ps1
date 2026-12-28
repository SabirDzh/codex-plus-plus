# Isolated source-only safety regression test. No real profile or installer target is used.
[CmdletBinding()]
param([switch]$DirectOnly) # Exercise path checks without invoking either wrapper.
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
$ownedState = @{}
. (Join-Path $repo 'install\windows\safety-preflight.ps1')

function Assert-True([bool]$Condition, [string]$Label) {
  if (-not $Condition) { throw "FAIL: $Label" }
  $script:passes++
  Write-Host "PASS: $Label"
}

function Restore-FixtureEngineHome($Value) {
  # On newer .NET runtimes PowerShell's untyped $null can bind as an empty
  # string. Explicit null preserves an originally absent environment variable.
  if ($null -eq $Value) { [Environment]::SetEnvironmentVariable('CODEX_HOME', [NullString]::Value, 'Process') }
  else { [Environment]::SetEnvironmentVariable('CODEX_HOME', $Value, 'Process') }
}

function Invoke-FixtureScript([string]$Script, [string[]]$Arguments) {
  # Do not set an execution-policy override. Use normal child process policy.
  # PowerShell 7 can promote a nonzero native exit to an exception; expected
  # failure is asserted by the caller, not by suppressing script errors.
  $oldPreference = $ErrorActionPreference
  $oldHome = [Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process')
  $ErrorActionPreference = 'Continue'
  try {
    # The child only sees an invented local engine-home value; it never
    # inherits a real or malformed CODEX_HOME from the invoking shell.
    [Environment]::SetEnvironmentVariable('CODEX_HOME', ([IO.Path]::Combine($fixture, 'synthetic-engine-home')), 'Process')
    $output = & $engine -NoLogo -NoProfile -NonInteractive -File $Script @Arguments 2>&1
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = ($output | Out-String).Trim() }
  } finally {
    Restore-FixtureEngineHome $oldHome
    $ErrorActionPreference = $oldPreference
  }
}

function Get-FixtureSnapshot([string]$Path, [bool]$Directory) {
  # Refuse reparse points in any observed parent before inspecting the final
  # entry. Use the native filesystem rather than a same-letter PSDrive.
  $parent = [IO.Path]::GetDirectoryName($Path)
  if ((Get-SafetyDirectoryStatus $parent 'Fixture parent') -ne 'existing-unverified') {
    throw 'Fixture cleanup refused because a parent directory changed.'
  }
  $literal = 'Microsoft.PowerShell.Core\FileSystem::' + $Path
  $item = Get-Item -LiteralPath $literal -Force -ErrorAction Stop
  if (-not [string]::Equals($item.FullName, [IO.Path]::GetFullPath($Path), [StringComparison]::OrdinalIgnoreCase) -or
      $item.PSIsContainer -ne $Directory -or
      ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'Fixture cleanup refused because an entry identity changed.'
  }
  $snapshot = @{ Directory = $Directory; Creation = $item.CreationTimeUtc.Ticks; Attributes = $item.Attributes }
  if (-not $Directory) {
    $snapshot.WriteTime = $item.LastWriteTimeUtc.Ticks
    $snapshot.Length = $item.Length
    $snapshot.Hash = (Get-FileHash -LiteralPath $literal -Algorithm SHA256).Hash
  }
  return $snapshot
}

function Assert-FixtureSnapshot([string]$Path, [bool]$Directory) {
  if (-not $ownedState.ContainsKey($Path)) { throw 'Fixture cleanup refused because an entry was never recorded.' }
  $expected = $ownedState[$Path]
  $actual = Get-FixtureSnapshot $Path $Directory
  if ($expected.Directory -ne $actual.Directory -or $expected.Creation -ne $actual.Creation -or
      $expected.Attributes -ne $actual.Attributes -or
      (-not $Directory -and ($expected.WriteTime -ne $actual.WriteTime -or $expected.Length -ne $actual.Length -or $expected.Hash -cne $actual.Hash))) {
    throw 'Fixture cleanup refused because an owned entry changed.'
  }
}

function Assert-FixtureParents([string]$Path) {
  # A replaced fixture root or owned subdirectory must not authorize deletion
  # even when a replacement has the same lexical path. This detects observed
  # changes; it is not an atomic filesystem identity/locking primitive.
  $parent = [IO.Path]::GetDirectoryName($Path)
  while (Test-SafetyPathContains $fixture $parent) {
    Assert-FixtureSnapshot $parent $true
    if ([string]::Equals($parent, $fixture, [StringComparison]::OrdinalIgnoreCase)) { break }
    $parent = [IO.Path]::GetDirectoryName($parent)
  }
}

try {
  # Refuse to create a fixture below a reparse point, and record ownership only
  # after creation succeeds. No existing directories are adopted for cleanup.
  if ((Get-SafetyDirectoryStatus $PSScriptRoot 'Test directory') -ne 'existing-unverified') {
    throw 'Test directory does not exist as an ordinary local directory.'
  }
  New-Item -ItemType Directory -Path $fixture | Out-Null
  $ownsFixture = $true
  $ownedState[$fixture] = Get-FixtureSnapshot $fixture $true
  $source = Join-Path $fixture 'source'
  $dest = Join-Path $fixture 'candidate [literal]'
  $data = Join-Path $fixture 'profile'
  foreach ($p in @($source, $dest, $data)) {
    New-Item -ItemType Directory -Path $p | Out-Null
    $ownedDirs += $p
    $ownedState[$p] = Get-FixtureSnapshot $p $true
  }
  # The source is deliberately not an executable application.
  $sourceFile = Join-Path $source 'source.txt'
  $appFile = Join-Path $dest 'never-delete.txt'
  $profileFile = Join-Path $data 'never-change.txt'
  foreach ($p in @($sourceFile, $appFile, $profileFile)) {
    # Exclusive file creation; no pre-existing file is ever adopted or
    # truncated. Unique synthetic contents also help verify cleanup identity.
    $bytes = [Text.Encoding]::UTF8.GetBytes('fixture only ' + [Guid]::NewGuid().ToString('N'))
    $stream = [IO.File]::Open($p, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    $ownedFiles += $p
    $ownedState[$p] = Get-FixtureSnapshot $p $false
  }
  $baseline = @{}
  foreach ($p in @($sourceFile, $appFile, $profileFile)) { $baseline[$p] = (Get-FileHash -LiteralPath $p).Hash }

  # The lexical validators are exercised directly; no filesystem API is
  # invoked with reserved console-device names or potential short aliases.
  foreach ($component in @('CONIN$', 'CONOUT$.txt', 'COM0', 'LPT0', 'ALONGF~1', 'ALONGF~1.TXT')) {
    $rejected = $false
    try { $null = ConvertTo-SafetyDirectoryPath (Join-Path $fixture $component) 'Fixture' }
    catch { $rejected = $_.Exception.Message -eq 'Fixture contains an ambiguous or reserved path component.' }
    Assert-True $rejected "ambiguous device or short alias path rejected: $component"
    $rejected = $false
    try { Assert-SafetyAppName $component }
    catch { $rejected = $_.Exception.Message -eq 'AppName must be a non-reserved single file name; no shortcut changes are supported.' }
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
  Assert-SafetyOrdinaryVolumeRoot ([IO.FileAttributes]::Directory) 'Fixture'
  Assert-True $true 'ordinary synthetic volume root accepted'
  $rejected = $false
  try { Assert-SafetyOrdinaryVolumeRoot ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint) 'Fixture' }
  catch { $rejected = $_.Exception.Message -match 'not an ordinary directory' }
  Assert-True $rejected 'reparse synthetic volume root rejected'
  $rejected = $false
  try { Assert-SafetyOrdinaryVolumeRoot ([IO.FileAttributes]::Normal) 'Fixture' }
  catch { $rejected = $_.Exception.Message -match 'not an ordinary directory' }
  Assert-True $rejected 'non-directory synthetic volume root rejected'

  # Invalid local paths must be genuine refusals (not an absent directory or
  # an unrelated filesystem exception). All are checked before metadata I/O.
  $pathCases = @(
    @{ Name = 'overlong component'; Path = ($fixture + '\' + ('x' * 256)); Reason = 'Fixture contains an overlong path component.' },
    @{ Name = 'overlong full path'; Path = ($fixture + '\' + ('abc\' * 8200) + 'end'); Reason = 'Fixture exceeds the supported Windows path length.' },
    @{ Name = 'non-ASCII drive letter'; Path = ([string][char]0x212a + ':\fixture'); Reason = 'Fixture must be an explicit drive-qualified local path.' },
    @{ Name = 'interior leading whitespace'; Path = ($fixture + '\ leading'); Reason = 'Fixture contains an ambiguous or reserved path component.' },
    @{ Name = 'interior Unicode whitespace'; Path = ($fixture + '\trailing' + [char]0xa0); Reason = 'Fixture contains an ambiguous or reserved path component.' },
    @{ Name = 'control DEL'; Path = ($fixture + '\bad' + [char]0x7f); Reason = 'Fixture contains an ambiguous or reserved path component.' },
    @{ Name = 'repeated trailing separator'; Path = ($fixture + '\\'); Reason = 'Fixture contains an ambiguous or reserved path component.' }
  )
  foreach ($case in $pathCases) {
    $rejected = $false
    try { $null = Get-SafetyDirectoryStatus $case.Path 'Fixture' }
    catch { $rejected = $_.Exception.Message -ceq $case.Reason }
    Assert-True $rejected "status rejects $($case.Name) with exact reason"
  }
  foreach ($invalidName in @(' leading', ('trailing' + [char]0xa0), ('bad' + [char]0x7f))) {
    $rejected = $false
    try { Assert-SafetyAppName $invalidName }
    catch { $rejected = $_.Exception.Message -ceq 'AppName must be a non-reserved single file name; no shortcut changes are supported.' }
    Assert-True $rejected "AppName rejects whitespace or control character (length $($invalidName.Length))"
  }

  # A scoped synthetic PSDrive with the same drive letter must not redirect
  # metadata inspection. Exiting the script block removes only that mapping;
  # the real drive and current shell stay untouched.
  $driveName = [IO.Path]::GetPathRoot($fixture).Substring(0, 1)
  & {
    New-PSDrive -Name $driveName -PSProvider FileSystem -Root $source -Scope Local -ErrorAction Stop | Out-Null
    Assert-True ([string]::Equals((Get-PSDrive -Name $driveName).Root, $source, [StringComparison]::OrdinalIgnoreCase)) 'same-letter synthetic PSDrive actually shadows the drive in this scope'
    Assert-True ((Get-SafetyDirectoryStatus $dest 'Fixture') -eq 'existing-unverified') 'native metadata inspection ignores same-letter synthetic PSDrive'
    $missing = [IO.Path]::Combine($fixture, 'never-create')
    Assert-True ((Get-SafetyDirectoryStatus $missing 'Fixture') -eq 'absent-unverified') 'missing native directory remains absent under synthetic PSDrive'
  }

  # Exercise ownership checks against a deliberately wrong saved fingerprint
  # without mutating or deleting the fixture file itself.
  $recorded = $ownedState[$sourceFile]
  $wrong = $recorded.Clone()
  $wrong.Hash = 'wrong-synthetic-fingerprint'
  $ownedState[$sourceFile] = $wrong
  try {
    $rejected = $false
    try { Assert-FixtureSnapshot $sourceFile $false }
    catch { $rejected = $_.Exception.Message -ceq 'Fixture cleanup refused because an owned entry changed.' }
    Assert-True $rejected 'cleanup refuses mismatched owned-file fingerprint'
  } finally { $ownedState[$sourceFile] = $recorded }
  $recorded = $ownedState[$source]
  $wrong = $recorded.Clone()
  $wrong.Creation = -1
  $ownedState[$source] = $wrong
  try {
    $rejected = $false
    try { Assert-FixtureParents $sourceFile }
    catch { $rejected = $_.Exception.Message -ceq 'Fixture cleanup refused because an owned entry changed.' }
    Assert-True $rejected 'cleanup refuses mismatched owned-parent fingerprint'
  } finally { $ownedState[$source] = $recorded }

  # The engine-home protection is tested lexically against an invented path.
  # Do not inspect the real engine home or change persistent environment state.
  $inheritedHome = [Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process')
  try {
    $env:CODEX_HOME = Join-Path $fixture 'synthetic-engine-home'
    $overlapCase = 0
    foreach ($target in @($fixture, $env:CODEX_HOME, (Join-Path $env:CODEX_HOME 'nested'))) {
      $overlapCase++
      $rejected = $false
      try { Assert-SafetyNotProtectedTarget $target 'Fixture' }
      catch { $rejected = $_.Exception.Message -match 'protected engine home' }
      Assert-True $rejected "engine-home target or overlap rejected (case $overlapCase)"
    }
    Assert-SafetyNotProtectedTarget $dest 'Distinct fixture target'
    Assert-True $true 'distinct sibling to synthetic engine home allowed'
    $invalidHomes = @(
      'relative-engine-home', '   ', ($fixture + '\ALONGF~1'), ($fixture + '\wild*home'),
      ($fixture + '\CONIN$'), ($fixture + '\' + ('x' * 256)),
      ($fixture + '\nested\..\other'), ($fixture + '\ leading'),
      ($fixture + '\trailing' + [char]0xa0), ([string][char]0x212a + ':\fixture'),
      ($fixture + '\trailing.'))
    for ($i = 0; $i -lt $invalidHomes.Count; $i++) {
      [Environment]::SetEnvironmentVariable('CODEX_HOME', $invalidHomes[$i], 'Process')
      $rejected = $false
      try { Assert-SafetyNotProtectedTarget $dest 'Fixture' }
      catch { $rejected = $_.Exception.Message -ceq 'Inherited engine home identity is unverified; path safety cannot be established.' }
      Assert-True $rejected "ambiguous inherited engine home rejected (case $($i + 1))"
    }
    [Environment]::SetEnvironmentVariable('CODEX_HOME', ([IO.Path]::Combine($fixture, 'synthetic-engine-home')), 'Process')
    $directReport = New-WindowsSafetyReport -Action install -SrcApp $source -DestDir $dest -DataDir $data -AppName 'Fixture Safety'
    Assert-True ($directReport.mode -eq 'read-only-safety-check' -and -not $directReport.mutationsAuthorized -and
      $directReport.destinationStatus -eq 'existing-unverified' -and $directReport.profileStatus -eq 'existing-unverified') 'direct safety report retains non-authorizing status under synthetic engine home'
  } finally {
    Restore-FixtureEngineHome $inheritedHome
  }
  Assert-True ([Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process') -ceq $inheritedHome) 'inherited environment restored after direct tests'

  if ($DirectOnly) {
    Write-Host "$passes direct safety assertions passed"
    return
  }

  $baseInstall = @('-SrcApp', $source, '-DestDir', $dest, '-DataDir', $data, '-AppName', 'Fixture Safety')
  $baseUninstall = @('-DestDir', $dest, '-DataDir', $data, '-AppName', 'Fixture Safety')

  # First red check never enters the legacy install body because that script
  # does not recognize -SafetyCheckOnly.
  $result = Invoke-FixtureScript $install (@('-SafetyCheckOnly') + $baseInstall)
  Assert-True ($result.ExitCode -eq 0) 'install safety-check exits successfully'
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
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'Destination must not be a drive root\.') 'drive root rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', 'relative-path', '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'Destination must be an explicit drive-qualified local path\.') 'relative destination rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', (Join-Path $fixture 'wild*card'), '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'Destination contains an ambiguous or reserved path component\.') 'wildcard rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', $dest, '-DataDir', $data, '-AppName', '..\other')
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'AppName must be a non-reserved single file name') 'shortcut path injection rejected'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', $dest, '-DataDir', $data, '-AllowUntestedSource')
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'AllowUntestedSource is unsupported by the source-only candidate') 'untested-source flag cannot authorize a dry run'

  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-DestDir', $dest, '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'Source must be an explicit drive-qualified local path\.') 'install safety check requires an explicit source'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', ($dest + '\'), '-DataDir', $data)
  Assert-True ($result.ExitCode -eq 0 -and (($result.Output | ConvertFrom-Json).destination -eq $dest)) 'trailing separator normalized without rewriting path'
  $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', $dest.ToUpperInvariant(), '-DataDir', $dest)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'overlap') 'overlap comparison is case-insensitive'
  $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', $appFile, '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'Destination is not a directory\.') 'regular file rejected as destination directory'
  $missing = Join-Path $fixture 'never-create'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', $missing, '-DataDir', $data)
  Assert-True ($result.ExitCode -eq 0 -and (($result.Output | ConvertFrom-Json).destinationStatus -eq 'absent-unverified') -and -not (Test-Path -LiteralPath $missing)) 'absent destination remains absent'
  $result = Invoke-FixtureScript $install @('-SafetyCheckOnly', '-SrcApp', $source, '-DestDir', (Join-Path $fixture 'nested\..\other'), '-DataDir', $data)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'Destination contains an ambiguous or reserved path component\.') 'ambiguous parent traversal rejected'
  $result = Invoke-FixtureScript $install (@('-SafetyCheckOnly', '-CheckClient') + $baseInstall)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'by itself') 'standalone original-client check cannot be mixed with fixture options'
  $result = Invoke-FixtureScript $install (@('-SafetyCheckOnly', '-OpenClient') + $baseInstall)
  Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'by itself') 'standalone original-client activation cannot be mixed with fixture options'

  # A junction points only to a synthetic sibling in this fixture. The guarded
  # script must reject its ancestor without discovering any files through it.
  # Remove the link itself (non-recursively) before fixture cleanup.
  $junction = Join-Path $fixture 'junction'
  $ownsJunction = $false
  $junctionCreation = $null
  try {
    New-Item -ItemType Junction -Path $junction -Target $source -ErrorAction Stop | Out-Null
    $ownsJunction = $true
    Assert-FixtureParents $junction
    $junctionCreation = (Get-Item -LiteralPath ('Microsoft.PowerShell.Core\FileSystem::' + $junction) -Force).CreationTimeUtc.Ticks
    $result = Invoke-FixtureScript $uninstall @('-SafetyCheckOnly', '-DestDir', (Join-Path $junction 'nested'), '-DataDir', $data)
    Assert-True ($result.ExitCode -ne 0 -and $result.Output -match 'reparse point') 'junction ancestor rejected'
  } finally {
    if ($ownsJunction) {
      Assert-FixtureParents $junction
      $link = Get-Item -LiteralPath ('Microsoft.PowerShell.Core\FileSystem::' + $junction) -Force
      if (($link.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0 -or
          $link.FullName -ne [IO.Path]::GetFullPath($junction) -or $link.LinkType -ne 'Junction' -or
          $null -eq $junctionCreation -or $link.CreationTimeUtc.Ticks -ne $junctionCreation -or
          -not [string]::Equals([string]$link.Target, $source, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Junction fixture cleanup refused because the link identity changed.'
      }
      Assert-FixtureParents $junction
      [IO.Directory]::Delete($junction, $false)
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
    $expected = [IO.Path]::GetFullPath($fixture)
    $tools = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'
    if (-not $expected.StartsWith($tools, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($expected) -cnotmatch '^\.safety-fixture-[a-f0-9]{32}$' -or
        (Get-SafetyDirectoryStatus $expected 'Fixture cleanup directory') -ne 'existing-unverified') {
      throw 'Fixture cleanup refused because the path identity changed.'
    }
    Assert-FixtureSnapshot $fixture $true

    # Validate the direct children of each known directory before deleting
    # anything. Never enumerate or delete through an unexpected link, and
    # leave unexpected contents untouched for manual investigation.
    $known = @($ownedFiles) + @($ownedDirs)
    foreach ($dir in @($fixture) + @($ownedDirs)) {
      Assert-FixtureParents $dir
      Assert-FixtureSnapshot $dir $true
      foreach ($child in @(Get-ChildItem -LiteralPath ('Microsoft.PowerShell.Core\FileSystem::' + $dir) -Force)) {
        if ($child.FullName -cnotin $known -or
            ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
            ($child.PSIsContainer -ne ($child.FullName -cin $ownedDirs))) {
          throw 'Fixture cleanup refused because an unexpected entry was found.'
        }
      }
    }
    foreach ($file in $ownedFiles) {
      Assert-FixtureParents $file
      Assert-FixtureSnapshot $file $false
    }

    # All removals are explicit and non-recursive. If a directory has gained
    # new contents, the directory deletion fails rather than removing them.
    # Recheck recorded metadata and contents immediately before each removal;
    # this detects observable changes but cannot guarantee atomicity against
    # an uncooperative process replacing the entry after validation.
    foreach ($file in $ownedFiles) {
      Assert-FixtureParents $file
      Assert-FixtureSnapshot $file $false
      Assert-FixtureParents $file
      [IO.File]::Delete($file)
    }
    foreach ($dir in $ownedDirs) {
      Assert-FixtureParents $dir
      Assert-FixtureSnapshot $dir $true
      [IO.Directory]::Delete($dir, $false)
    }
    Assert-FixtureSnapshot $fixture $true
    [IO.Directory]::Delete($fixture, $false)
  }
}
