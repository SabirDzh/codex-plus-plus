# Read-only path checks for the experimental source-only Windows candidate.
# A successful report does not prove ownership of an installation and never
# authorizes installation, migration, shortcut changes, or recursive removal.

function Test-SafetyAmbiguousDeviceOrAlias {
  param([string]$Name)
  # Refuse additional DOS console-device names and conservative device digits.
  # Also refuse common short-name alias syntax: a lexical overlap check cannot
  # establish the long-name identity, even if the path happens to be absent.
  return ($Name -match '^(?i:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])\s*(?:\.|$)' -or
    $Name -match '~[0-9]+(?:\.[^.]+)?$')
}

function ConvertTo-SafetyDirectoryPath {
  param([string]$Candidate, [string]$Label)
  # PowerShell's default regex comparison is Unicode case-insensitive. A
  # case-folded non-ASCII drive letter is not a Windows drive designator.
  if ([string]::IsNullOrWhiteSpace($Candidate) -or $Candidate -cnotmatch '^[A-Za-z]:[\\/]') {
    throw "$Label must be an explicit drive-qualified local path."
  }

  # Never use a relative path / the process working directory. Treat valid
  # square brackets literally, and reject wildcard and device path syntax.
  $normalized = $Candidate.Replace('/', '\')
  if ($normalized.EndsWith('\')) { $normalized = $normalized.Substring(0, $normalized.Length - 1) }
  if ($normalized.Length -le 2) { throw "$Label must not be a drive root." }
  if ($normalized.Length -gt 32760) { throw "$Label exceeds the supported Windows path length." }
  foreach ($part in $normalized.Substring(3).Split('\')) {
    if ($part.Length -gt 255) { throw "$Label contains an overlong path component." }
    if ([string]::IsNullOrWhiteSpace($part) -or $part -eq '.' -or $part -eq '..' -or
        $part -match '[<>:"|?*\x00-\x1f\x7f]' -or $part.EndsWith('.') -or $part.Trim() -cne $part -or
        (Test-SafetyAmbiguousDeviceOrAlias $part)) {
      throw "$Label contains an ambiguous or reserved path component."
    }
  }

  return [IO.Path]::GetFullPath($normalized)
}

function Test-SafetyPathContains {
  param([string]$Parent, [string]$Child)
  $comparison = [StringComparison]::OrdinalIgnoreCase
  $parentPath = $Parent.TrimEnd('\')
  $childPath = $Child.TrimEnd('\')
  return ([string]::Equals($parentPath, $childPath, $comparison) -or
    $childPath.StartsWith($parentPath + '\', $comparison))
}

function Assert-SafetyDistinctPaths {
  param([string]$First, [string]$Second, [string]$FirstLabel, [string]$SecondLabel)
  if ((Test-SafetyPathContains $First $Second) -or (Test-SafetyPathContains $Second $First)) {
    throw "$FirstLabel and $SecondLabel overlap. Use distinct paths."
  }
}

function Assert-SafetyAppName {
  param([string]$AppName)
  if ([string]::IsNullOrWhiteSpace($AppName) -or $AppName.Length -gt 80 -or
      $AppName -match '[\\/:*?"<>|\x00-\x1f\x7f]' -or
      $AppName.EndsWith('.') -or $AppName.Trim() -cne $AppName -or
      (Test-SafetyAmbiguousDeviceOrAlias $AppName)) {
    throw 'AppName must be a non-reserved single file name; no shortcut changes are supported.'
  }
}

function Assert-SafetyNotProtectedTarget {
  param([string]$Path, [string]$Label)
  $protectedRoots = @(
    [Environment]::GetFolderPath('UserProfile'),
    [Environment]::GetFolderPath('LocalApplicationData'),
    [Environment]::GetFolderPath('ApplicationData'),
    [Environment]::GetFolderPath('DesktopDirectory'),
    [Environment]::GetFolderPath('Programs')
  )
  foreach ($protected in $protectedRoots) {
    if (-not [string]::IsNullOrWhiteSpace($protected) -and (Test-SafetyPathContains $Path $protected)) {
      throw "$Label would encompass a protected user directory."
    }
  }

  # Source files may reside under these directories. A proposed mutable target
  # must never encompass or reside inside them, even in a dry-run report.
  $systemRoots = @(
    [Environment]::GetFolderPath('Windows'),
    [Environment]::GetFolderPath('System'),
    [Environment]::GetFolderPath('SystemX86'),
    [Environment]::GetFolderPath('ProgramFiles'),
    [Environment]::GetFolderPath('ProgramFilesX86'),
    [Environment]::GetFolderPath('CommonApplicationData'),
    $env:WINDIR, $env:ProgramFiles, $env:ProgramW6432, ${env:ProgramFiles(x86)}
  )
  foreach ($protected in $systemRoots) {
    if (-not [string]::IsNullOrWhiteSpace($protected) -and
        ((Test-SafetyPathContains $Path $protected) -or (Test-SafetyPathContains $protected $Path))) {
      throw "$Label conflicts with a protected system directory."
    }
  }

  # The original engine's default or explicitly inherited home is never a
  # proposed install/removal target. This is lexical only; nothing in either
  # directory is inspected here.
  $userRoot = [Environment]::GetFolderPath('UserProfile')
  $engineRoots = @()
  $inherited = [Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process')
  if ($null -ne $inherited) {
    try { $engineRoots += ConvertTo-SafetyDirectoryPath $inherited 'Inherited engine home' }
    catch { throw 'Inherited engine home identity is unverified; path safety cannot be established.' }
  }
  if (-not [string]::IsNullOrWhiteSpace($userRoot)) {
    try { $engineRoots += ConvertTo-SafetyDirectoryPath ([IO.Path]::Combine($userRoot, '.codex')) 'Default engine home' }
    catch { throw 'Default engine home identity is unverified; path safety cannot be established.' }
  } else {
    throw 'Default engine home identity is unverified; path safety cannot be established.'
  }
  foreach ($protected in $engineRoots) {
    if ((Test-SafetyPathContains $Path $protected) -or (Test-SafetyPathContains $protected $Path)) {
      throw "$Label conflicts with a protected engine home."
    }
  }
}

function Assert-SafetyLocalReadyDrive {
  param([IO.DriveType]$Type, [bool]$IsReady, [string]$Label)
  if ($Type -notin @([IO.DriveType]::Fixed, [IO.DriveType]::Removable, [IO.DriveType]::Ram)) {
    throw "$Label must be on a verified local drive."
  }
  if (-not $IsReady) { throw "$Label drive is not ready." }
}

function Assert-SafetyOrdinaryVolumeRoot {
  param([IO.FileAttributes]$Attributes, [string]$Label)
  if (($Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
      ($Attributes -band [IO.FileAttributes]::Directory) -eq 0) {
    throw "$Label drive root is not an ordinary directory."
  }
}

function Get-SafetyDirectoryStatus {
  param([string]$Path, [string]$Label)
  $Path = ConvertTo-SafetyDirectoryPath $Path $Label
  $root = [IO.Path]::GetPathRoot($Path)
  $drive = [IO.DriveInfo]::new($root)
  $driveType = $drive.DriveType
  # Do not probe readiness for unsupported network or unknown drives.
  $ready = $false
  if ($driveType -in @([IO.DriveType]::Fixed, [IO.DriveType]::Removable, [IO.DriveType]::Ram)) {
    $ready = $drive.IsReady
  }
  Assert-SafetyLocalReadyDrive $driveType $ready $Label
  try { $rootAttributes = [IO.File]::GetAttributes($root) }
  catch { throw "$Label drive root could not be inspected." }
  Assert-SafetyOrdinaryVolumeRoot $rootAttributes $Label

  # Inspect ancestors in order. Do not follow a junction / symlink and do not
  # enumerate directory contents. A missing path is not proof of ownership.
  $current = $root
  foreach ($component in $Path.Substring($root.Length).Split('\')) {
    # Native paths must never be interpreted relative to a PowerShell PSDrive
    # (a same-letter local PSDrive may shadow the actual filesystem drive).
    $current = [IO.Path]::Combine($current, $component)
    try {
      $attributes = [IO.File]::GetAttributes($current)
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
      return 'absent-unverified'
    } catch {
      throw "$Label could not be inspected without following an unknown path."
    }
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$Label uses a reparse point; ownership and path identity are unverified."
    }
    if (($attributes -band [IO.FileAttributes]::Directory) -eq 0) { throw "$Label is not a directory." }
    try {
      # Provider-qualified names bypass any PSDrive mapping. If the entry
      # vanished since native inspection, fail closed rather than claim absence.
      $item = Get-Item -LiteralPath ('Microsoft.PowerShell.Core\FileSystem::' + $current) -Force -ErrorAction Stop
    } catch { throw "$Label could not be inspected without following an unknown path." }
    if ($item.PSProvider.Name -ne 'FileSystem' -or -not $item.PSIsContainer) {
      throw "$Label is not a directory."
    }
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$Label uses a reparse point; ownership and path identity are unverified."
    }
    if (-not [string]::Equals($item.Name, $component, [StringComparison]::OrdinalIgnoreCase)) {
      throw "$Label resolves to an unexpected directory name; path identity is unverified."
    }
  }
  return 'existing-unverified'
}

function New-WindowsSafetyReport {
  param([string]$Action, [string]$SrcApp, [string]$DestDir, [string]$DataDir, [string]$AppName)
  if ($Action -notin @('install', 'uninstall')) { throw 'Unknown safety-check action.' }
  Assert-SafetyAppName $AppName
  $destination = ConvertTo-SafetyDirectoryPath $DestDir 'Destination'
  $profile = ConvertTo-SafetyDirectoryPath $DataDir 'Profile'
  Assert-SafetyNotProtectedTarget $destination 'Destination'
  Assert-SafetyNotProtectedTarget $profile 'Profile'
  Assert-SafetyDistinctPaths $destination $profile 'Destination' 'Profile'

  $source = $null
  $sourceStatus = 'not-applicable'
  if ($Action -eq 'install') {
    $source = ConvertTo-SafetyDirectoryPath $SrcApp 'Source'
    Assert-SafetyDistinctPaths $source $destination 'Source' 'Destination'
    Assert-SafetyDistinctPaths $source $profile 'Source' 'Profile'
    $sourceStatus = Get-SafetyDirectoryStatus $source 'Source'
  }

  return [ordered]@{
    mode = 'read-only-safety-check'
    action = $Action
    mutationsAuthorized = $false
    pathIdentity = 'unverified-lexical-only'
    source = $source
    sourceStatus = $sourceStatus
    destination = $destination
    destinationStatus = Get-SafetyDirectoryStatus $destination 'Destination'
    profile = $profile
    profileStatus = Get-SafetyDirectoryStatus $profile 'Profile'
    profilePolicy = 'preserved'
    shortcutPolicy = 'preserved'
    thirdPartyIntegration = 'not-managed'
    note = 'Experimental source-only candidate. Path checks do not certify a build or establish ownership. No files, shortcuts, profiles, integration settings or registrations are changed.'
  }
}
