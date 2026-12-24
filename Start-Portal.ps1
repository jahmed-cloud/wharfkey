<#
.SYNOPSIS
    Starts Wharfkey from this folder in the background and opens http://localhost:9000.

.DESCRIPTION
    Your links, logins and settings stay in this folder (vault.json and settings.json).

.EXAMPLE
    .\Start-Portal.ps1           # start (if not already running) and open the browser
    .\Start-Portal.ps1 -NoOpen   # start without opening the browser
    .\Start-Portal.ps1 -Stop     # stop it
    .\Start-Portal.ps1 -SignIn   # for a startup shortcut: also starts the apps chosen in Settings
#>
[CmdletBinding()]
param(
    [int] $Port = 9000,
    [switch] $NoOpen,
    [switch] $SignIn,
    [switch] $Stop
)

$ErrorActionPreference = 'Stop'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'node is not on PATH. Install Node.js 20 or newer.' }

$options = @($(if ($Stop) { 'stop' } else { 'start' }), '--port', $Port)
if ($NoOpen) { $options += '--no-open' }
if ($SignIn) { $options += '--sign-in' }

$before = $env:WHARFKEY_HOME
$env:WHARFKEY_HOME = $PSScriptRoot
try { node (Join-Path $PSScriptRoot 'bin\wharfkey.js') @options }
finally { $env:WHARFKEY_HOME = $before }
