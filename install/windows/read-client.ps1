# Windows PowerShell 5.1. Read-only inventory of the current user's Store client.
# No install location, user profile, or file inside a package is traversed.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$family = 'OpenAI.Codex_2p2nqsd0c76g0'
$os = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$build = '{0}.{1}.{2}.{3}' -f $os.CurrentMajorVersionNumber,$os.CurrentMinorVersionNumber,$os.CurrentBuildNumber,$os.UBR

$rows = @(
  foreach ($p in @(Get-AppxPackage -Name 'OpenAI.Codex' -PackageTypeFilter Main)) {
    if ($p.PackageFamilyName -ine $family) { continue }
    $row = [ordered]@{
      family = [string]$p.PackageFamilyName
      version = [string]$p.Version
      signatureKind = [string]$p.SignatureKind
      status = [string]$p.Status
      development = [bool]$p.IsDevelopmentMode
      targets = @()
      apps = @()
    }
    # Read a manifest only for a healthy Store registration. Failed queries
    # are not the same as a missing package and must not select an older one.
    if (!$row.development -and $row.signatureKind -eq 'Store' -and $row.status -eq 'Ok') {
      $m = Get-AppxPackageManifest -Package $p.PackageFullName
      $row.targets = @(foreach ($t in $m.SelectNodes('/*[local-name()="Package"]/*[local-name()="Dependencies"]/*[local-name()="TargetDeviceFamily"]')) {
        [ordered]@{ name = $t.GetAttribute('Name'); min = $t.GetAttribute('MinVersion') }
      })
      $row.apps = @(foreach ($a in $m.SelectNodes('/*[local-name()="Package"]/*[local-name()="Applications"]/*[local-name()="Application"]')) {
        $a.GetAttribute('Id')
      })
    }
    $row
  }
)
$visible = @()
if ($rows.Count -gt 0) {
  $visible = @(Get-StartApps | Where-Object { $_.AppID -like ($family + '!*') } | ForEach-Object { [string]$_.AppID })
}
[ordered]@{
  hostVersion = $build
  installationType = [string]$os.InstallationType
  packages = $rows
  startApps = $visible
} | ConvertTo-Json -Compress -Depth 6
