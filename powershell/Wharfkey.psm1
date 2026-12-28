# PowerShell commands for Wharfkey. The app itself is in the "programs" folder next to this file.
Set-StrictMode -Version Latest

function Get-WharfkeyProgram {
    # Windows PowerShell has no $IsWindows, and only exists on Windows.
    if ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows) { return Join-Path $PSScriptRoot 'programs/win32-x64/wharfkey.exe' }
    $system = '{0}-{1}' -f $(if ($IsMacOS) { 'darwin' } else { 'linux' }), "$([Runtime.InteropServices.RuntimeInformation]::OSArchitecture)".ToLowerInvariant()
    $program = Join-Path $PSScriptRoot "programs/$system/wharfkey"
    if (-not (Test-Path -LiteralPath $program)) { throw "There is no ready-made Wharfkey for $system." }
    # A module arrives without the mark that says a file may be run.
    if ((Get-Item -LiteralPath $program).UnixMode -notlike '*x*') { chmod a+x $program }
    $program
}

function Invoke-WharfkeyCli {
    param([Parameter(Mandatory)] [string[]] $Arguments, [string] $DataPath)
    $program = Get-WharfkeyProgram
    if ($DataPath) { $Arguments += '--home', $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataPath) }
    # Errors are read as text, so Windows PowerShell does not turn them into red walls of its own.
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $output = & $program @Arguments 2>&1 | ForEach-Object { "$_" } }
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

function Start-WharfkeyAgent {
    <#
    .SYNOPSIS
        Lets the Wharfkey on another machine manage the containers of this one. Shows a join code.
    .DESCRIPTION
        Paste the code in that Wharfkey: Machines, Add a machine, Other ways. It works once, within 15 minutes.
        Whoever joins can control all containers here.
    .PARAMETER Port
        TCP port the agent listens on. Default 9010.
    .PARAMETER AtSignIn
        Also start the agent by itself from now on.
    .EXAMPLE
        Start-WharfkeyAgent
    #>
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([string])]
    param([ValidateRange(1, 65535)] [int] $Port, [switch] $AtSignIn, [string] $DataPath)
    if ($PSCmdlet.ShouldProcess('this machine', 'Start the Wharfkey agent')) {
        $options = @('agent')
        if ($Port) { $options += '--port', "$Port" }
        Invoke-WharfkeyCli -Arguments $options -DataPath $DataPath
        if ($AtSignIn) { Invoke-WharfkeyCli -Arguments 'agent', 'startup', 'on' -DataPath $DataPath }
    }
}

function Stop-WharfkeyAgent {
    <#
    .SYNOPSIS
        Stops the Wharfkey agent on this machine. The containers keep running.
    .EXAMPLE
        Stop-WharfkeyAgent
    #>
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([string])]
    param([string] $DataPath)
    if ($PSCmdlet.ShouldProcess('this machine', 'Stop the Wharfkey agent')) {
        Invoke-WharfkeyCli -Arguments 'agent', 'stop' -DataPath $DataPath
    }
}

Export-ModuleMember -Function Start-Wharfkey, Stop-Wharfkey, Get-Wharfkey, New-WharfkeyShortcut, Start-WharfkeyAgent, Stop-WharfkeyAgent
