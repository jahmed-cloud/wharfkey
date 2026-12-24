<#
.SYNOPSIS
    Starts the Container Portal (http://localhost:9000) in the background and opens it.

.DESCRIPTION
    The portal lists every Podman container, groups them by compose project, shows their ports
    as clickable URLs / connection strings, shows logins found in the container settings, and
    lets you start, stop and restart them. Logins you type in yourself are saved as plain text
    in vault.json next to this script (test credentials only). It listens on 127.0.0.1 only.

.EXAMPLE
    .\Start-Portal.ps1           # start (if not already running) and open the browser
    .\Start-Portal.ps1 -NoOpen   # start without opening the browser
    .\Start-Portal.ps1 -Stop     # stop the portal
#>
[CmdletBinding()]
param(
    [int] $Port = 9000,
    [switch] $NoOpen,
    [switch] $Stop
)

$ErrorActionPreference = 'Stop'
$server = Join-Path $PSScriptRoot 'server.js'
$pidFile = Join-Path $PSScriptRoot 'portal.pid'
$logFile = Join-Path $PSScriptRoot 'portal.log'
$url = "http://localhost:$Port"

function Get-PortalProcess {
    if (-not (Test-Path $pidFile)) { return $null }
    $id = [int](Get-Content $pidFile -Raw)
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') { return $p }
    return $null
}

$running = Get-PortalProcess

if ($Stop) {
    # /T also ends kubectl port-forwards the portal started.
    if ($running) { taskkill.exe /PID $running.Id /T /F | Out-Null; Write-Host 'Container Portal stopped.' }
    else { Write-Host 'Container Portal is not running.' }
    Remove-Item $pidFile -ErrorAction SilentlyContinue
    return
}

if (-not $running) {
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) { throw 'node is not on PATH. Install Node.js 18 or newer.' }
    $env:PORTAL_PORT = "$Port"
    $p = Start-Process -FilePath $node -ArgumentList "`"$server`"" -WorkingDirectory $PSScriptRoot `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput $logFile -RedirectStandardError "$logFile.err"
    Set-Content -Path $pidFile -Value $p.Id
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 250
        try { Invoke-WebRequest "$url/" -UseBasicParsing -TimeoutSec 2 | Out-Null; break } catch { }
    }
    Write-Host "Container Portal running on $url (pid $($p.Id))."
}
else {
    Write-Host "Container Portal already running on $url (pid $($running.Id))."
}

if (-not $NoOpen) { Start-Process $url }
