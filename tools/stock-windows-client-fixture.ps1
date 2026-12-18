# Tests ONLY. Parse but do not execute the installers; the read-only inventory
# adapter below sees only these fake cmdlets. No real app, registry or account.
$ErrorActionPreference = 'Stop'
$base = Join-Path (Split-Path -Parent $PSScriptRoot) 'install/windows'
foreach ($name in @('install.ps1','client.ps1','read-client.ps1')) {
  $parseErrors = $null
  $tokens = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $base $name), [ref]$tokens, [ref]$parseErrors
  )
  if ($parseErrors.Count -gt 0) { throw ('PowerShell syntax: ' + $name + ' ' + $parseErrors[0].Message) }
}
function Get-ItemProperty {
  param($LiteralPath)
  if ($LiteralPath -ne 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion') { throw 'Unexpected registry read.' }
  [pscustomobject]@{ InstallationType='Client';CurrentMajorVersionNumber=10;CurrentMinorVersionNumber=0;CurrentBuildNumber='19045';UBR=6000 }
}
function Get-AppxPackage {
  param($Name,$PackageTypeFilter)
  if ($Name -ne 'OpenAI.Codex' -or $PackageTypeFilter -ne 'Main') { throw 'Unexpected package query.' }
  [pscustomobject]@{
    PackageFamilyName='OpenAI.Codex_2p2nqsd0c76g0';PackageFullName='fixture-package'
    Version=[version]'26.1201.5000.0';SignatureKind='Store';Status='Ok';IsDevelopmentMode=$false
  }
  [pscustomobject]@{ PackageFamilyName='OpenAI.Codex_Other';PackageFullName='not-the-package' }
}
function Get-AppxPackageManifest {
  param($Package)
  if ($Package -ne 'fixture-package') { throw 'Unexpected manifest query.' }
  [xml]'<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Dependencies><TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.19044.0"/></Dependencies><Applications><Application Id="App"/><Application Id="HiddenHelper"/></Applications></Package>'
}
function Get-StartApps {
  [pscustomobject]@{AppID='OpenAI.Codex_2p2nqsd0c76g0!App'}
  [pscustomobject]@{AppID='Other.App_publisher!App'}
}
& (Join-Path $base 'read-client.ps1')
