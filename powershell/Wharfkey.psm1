# PowerShell commands for Wharfkey. The app itself is in the "app" folder next to this file.
Set-StrictMode -Version Latest

$script:Cli = Join-Path $PSScriptRoot 'app/bin/wharfkey.js'

function Invoke-WharfkeyCli {
    param([Parameter(Mandatory)] [string[]] $Arguments, [string] $DataPath)
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $major = if ($node) { [int] (& $node.Source -p 'process.versions.node.split(".")[0]') } else { 0 }
    if ($major -lt 20) {
        throw 'Wharfkey needs Node.js 20 or newer. Install it from https://nodejs.org or, on Windows, with: winget install OpenJS.NodeJS.LTS'
    }
    if ($DataPath) { $Arguments += '--home', $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataPath) }
    # Errors are read as text, so Windows PowerShell does not turn them into red walls of its own.
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $output = & $node.Source $script:Cli @Arguments 2>&1 | ForEach-Object { "$_" } }
    finally { $ErrorActionPreference = $previous }
    if ($LASTEXITCODE -ne 0) { throw ($output -join [Environment]::NewLine) }
    $output
}

function Start-Wharfkey {
    <#
    .SYNOPSIS
        Starts Wharfkey in the background, if needed, and opens its page.
    .PARAMETER Port
        Port of the page. Default 9000.
    .PARAMETER NoOpen
        Do not open the browser.
    .PARAMETER DataPath
        Folder for your links, logins and settings. Default: .wharfkey in your user folder, shared with the npm version.
    .EXAMPLE
        Start-Wharfkey
    .EXAMPLE
        Start-Wharfkey -Port 9001 -NoOpen
    #>
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([string])]
    param(
        [ValidateRange(1, 65535)] [int] $Port = 9000,
        [switch] $NoOpen,
        [string] $DataPath
    )
    if ($PSCmdlet.ShouldProcess("http://localhost:$Port", 'Start Wharfkey')) {
        $options = @('start', '--port', "$Port")
        if ($NoOpen) { $options += '--no-open' }
        Invoke-WharfkeyCli -Arguments $options -DataPath $DataPath
    }
}

function Stop-Wharfkey {
    <#
    .SYNOPSIS
        Stops Wharfkey. Your containers keep running.
    .EXAMPLE
        Stop-Wharfkey
    #>
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([string])]
    param([ValidateRange(1, 65535)] [int] $Port = 9000)
    if ($PSCmdlet.ShouldProcess("http://localhost:$Port", 'Stop Wharfkey')) {
        Invoke-WharfkeyCli -Arguments 'stop', '--port', "$Port"
    }
}

function Get-Wharfkey {
    <#
    .SYNOPSIS
        Tells whether Wharfkey is running, and which version.
    .EXAMPLE
        (Get-Wharfkey).Running
    #>
    [CmdletBinding()]
    param([ValidateRange(1, 65535)] [int] $Port = 9000)
    $info = $null
    try { $info = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/session" -Headers @{ 'X-Portal' = '1' } -TimeoutSec 3 -ErrorAction Stop } catch { Write-Verbose "Nothing answered: $_" }
    $running = [bool] ($info -and $info.PSObject.Properties['app'] -and $info.app -eq 'wharfkey')
    [pscustomobject] @{
        Running = $running
        Version = if ($running) { $info.version } else { $null }
        Url     = "http://localhost:$Port"
        Id      = if ($running) { $info.pid } else { $null }
    }
}

function New-WharfkeyShortcut {
    <#
    .SYNOPSIS
        Windows: puts Wharfkey on the desktop and in the Start menu, or makes it start when you sign in.
    .DESCRIPTION
        A shortcut belongs to the installed version of the module. Run this again after an update.
    .PARAMETER AtSignIn
        Start Wharfkey when you sign in, instead of adding it to the desktop and the Start menu.
    .EXAMPLE
        New-WharfkeyShortcut
    .EXAMPLE
        New-WharfkeyShortcut -AtSignIn
    #>
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([string])]
    param([switch] $AtSignIn, [ValidateRange(1, 65535)] [int] $Port = 9000, [string] $DataPath)
    $where = if ($AtSignIn) { 'the Startup folder' } else { 'the desktop and the Start menu' }
    if ($PSCmdlet.ShouldProcess($where, 'Add a Wharfkey shortcut')) {
        $options = @(if ($AtSignIn) { 'startup', 'on' } else { 'shortcuts' }) + '--port' + "$Port"
        Invoke-WharfkeyCli -Arguments $options -DataPath $DataPath
    }
}

Export-ModuleMember -Function Start-Wharfkey, Stop-Wharfkey, Get-Wharfkey, New-WharfkeyShortcut
