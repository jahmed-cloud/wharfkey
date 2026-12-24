<#
.SYNOPSIS
    Builds the PowerShell module into dist/Wharfkey, with the version from package.json.
.DESCRIPTION
    Needs the programs that GitHub builds, in the "programs" folder.
.EXAMPLE
    ./powershell/build.ps1
    Publish-PSResource -Path ./dist/Wharfkey -Repository PSGallery -ApiKey (Read-Host 'Key' -MaskInput)
#>
[CmdletBinding()]
param([string] $Destination)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (-not $Destination) { $Destination = Join-Path $root 'dist' }
$package = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$module = Join-Path $Destination 'Wharfkey'
node (Join-Path $root 'bin/check.js')
if ($LASTEXITCODE -ne 0) { throw 'The programs are not all there.' }

# Start from an empty folder, but only ever clear one that is a previous build.
if (Test-Path $module) {
    if (-not (Test-Path (Join-Path $module 'Wharfkey.psd1'))) { throw "$module exists and is not a Wharfkey build. Move it away first." }
    Remove-Item -LiteralPath $module -Recurse -Force
}
New-Item -ItemType Directory $module -Force | Out-Null
Copy-Item (Join-Path $root 'programs') $module -Recurse
Copy-Item (Join-Path $PSScriptRoot 'Wharfkey.psm1'), (Join-Path $root 'LICENSE') $module

New-ModuleManifest -Path (Join-Path $module 'Wharfkey.psd1') -RootModule 'Wharfkey.psm1' -ModuleVersion $package.version `
    -Guid '6d0f3c52-9b1e-4f0a-8a57-2f6f0c7b9e41' -Author $package.author -CompanyName $package.author -Copyright "(c) $($package.author)" `
    -Description "$($package.description) Start it with Start-Wharfkey." `
    -PowerShellVersion '5.1' -CompatiblePSEditions Desktop, Core `
    -FunctionsToExport 'Start-Wharfkey', 'Stop-Wharfkey', 'Get-Wharfkey', 'New-WharfkeyShortcut', 'Start-WharfkeyAgent', 'Stop-WharfkeyAgent' -CmdletsToExport @() -VariablesToExport @() -AliasesToExport @() `
    -Tags 'Docker', 'Podman', 'Kubernetes', 'Compose', 'Containers', 'Dashboard', 'Windows', 'Linux', 'MacOS' -ProjectUri 'https://github.com/jahmed-cloud/wharfkey' `
    -LicenseUri 'https://github.com/jahmed-cloud/wharfkey/blob/main/LICENSE' `
    -ReleaseNotes "https://github.com/jahmed-cloud/wharfkey/releases/tag/v$($package.version)"

$info = Test-ModuleManifest (Join-Path $module 'Wharfkey.psd1')
"Built $($info.Name) $($info.Version) in $module"
