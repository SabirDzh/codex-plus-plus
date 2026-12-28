# Read-only path checks for the experimental source-only Windows candidate.
# A successful report does not prove ownership of an installation and never
# authorizes installation, migration, shortcut changes, or recursive removal.

function ConvertTo-SafetyDirectoryPath {
  param([string]$Candidate, [string]$Label)
  if ([string]::IsNullOrWhiteSpace($Candidate) -or $Candidate -notmatch '^[A-Za-z]:[\\/]') {
    throw "$Label must be an explicit drive-qualified local path."
  }

  # Never use a relative path / the process working directory. Treat valid
  # square brackets literally, and reject wildcard and device path syntax.
  $normalized = $Candidate.Replace('/', '\').TrimEnd('\')
  if ($normalized.Length -le 2) { throw "$Label must not be a drive root." }
  foreach ($part in $normalized.Substring(3).Split('\')) {
    if ([string]::IsNullOrEmpty($part) -or $part -eq '.' -or $part -eq '..' -or
        $part -match '[<>:"|?*\x00-\x1f]' -or $part.EndsWith('.') -or $part.EndsWith(' ') -or
        $part -match '^(?i:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])\s*(?:\.|$)') {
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
      $AppName -match '[\\/:*?"<>|\x00-\x1f]' -or
      $AppName.EndsWith('.') -or $AppName.EndsWith(' ') -or
      $AppName -match '^(?i:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])\s*(?:\.|$)') {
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
  $systemRoots = @($env:WINDIR, $env:ProgramFiles, $env:ProgramW6432, ${env:ProgramFiles(x86)})
  foreach ($protected in $systemRoots) {
    if (-not [string]::IsNullOrWhiteSpace($protected) -and
        ((Test-SafetyPathContains $Path $protected) -or (Test-SafetyPathContains $protected $Path))) {
      throw "$Label conflicts with a protected system directory."
    }
  }
}

function Get-SafetyDirectoryStatus {
  param([string]$Path, [string]$Label)
  $root = [IO.Path]::GetPathRoot($Path)
  $drive = [IO.DriveInfo]::new($root)
  if ($drive.DriveType -notin @([IO.DriveType]::Fixed, [IO.DriveType]::Removable, [IO.DriveType]::Ram)) {
    throw "$Label must be on a verified local drive."
  }

  # Inspect ancestors in order. Do not follow a junction / symlink and do not
  # enumerate directory contents. A missing path is not proof of ownership.
  $current = $root
  foreach ($component in $Path.Substring($root.Length).Split('\')) {
    $current = Join-Path -Path $current -ChildPath $component
    try {
      $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
    } catch {
      if ($_.CategoryInfo.Category -eq [Management.Automation.ErrorCategory]::ObjectNotFound) {
        return 'absent-unverified'
      }
      throw "$Label could not be inspected without following an unknown path."
    }
    if ($item.PSProvider.Name -ne 'FileSystem' -or -not $item.PSIsContainer) {
      throw "$Label is not a directory."
    }
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$Label uses a reparse point; ownership and path identity are unverified."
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
