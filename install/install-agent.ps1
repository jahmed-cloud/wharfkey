# Installs Wharfkey on this PC, and lets the Wharfkey that made the code manage its containers.
#   & ([scriptblock]::Create((irm https://github.com/jahmed-cloud/wharfkey/releases/latest/download/install-agent.ps1))) <code>
# Get the code in your own Wharfkey: Machines, Add a machine.
# Needs no administrator rights. With them, it also opens the port of the agent in the firewall.
param([string] $Code)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($Code -notlike 'wkp1-*') { throw 'The code is missing. Copy the whole command from Wharfkey: Machines, Add a machine.' }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$source = if ($env:WHARFKEY_SOURCE) { $env:WHARFKEY_SOURCE } else { 'https://github.com/jahmed-cloud/wharfkey/releases/latest/download' }
$file = 'wharfkey-windows-x64.exe'
$folder = Join-Path $env:LOCALAPPDATA 'Programs\Wharfkey'
$program = Join-Path $folder 'wharfkey.exe'
$new = Join-Path $folder 'wharfkey-new.exe'

Write-Host "Installing Wharfkey in $folder"
$null = New-Item -ItemType Directory -Path $folder -Force
Invoke-WebRequest -UseBasicParsing "$source/$file" -OutFile $new
$sums = (Invoke-WebRequest -UseBasicParsing "$source/SHA256SUMS").Content
if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
$wanted = ($sums -split "`n" | Where-Object { $_ -match " $([regex]::Escape($file))\s*$" }) -split ' ' | Select-Object -First 1
# Not Get-FileHash: Windows PowerShell does not find it when it was started from PowerShell 7.
$stream = [IO.File]::OpenRead($new)
try { $sum = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($stream)).Replace('-', '') } finally { $stream.Close() }
if (-not $wanted -or $sum -ne $wanted) {
    Remove-Item $new
    throw 'The downloaded file is damaged. Nothing was installed.'
}
# What runs now is stopped first, and the page is started again afterwards.
$page = $false
if (Test-Path $program) {
    $page = "$(& $program status)" -match 'is running'
    if ($page) { $null = & $program stop }
    $null = & $program agent stop
}
# A program that was just stopped takes a moment to let go of its file.
for ($i = 0; ; $i++) {
    try { [IO.File]::Copy($new, $program, $true); break }
    catch {
        if ($i -ge 40) { throw "Wharfkey is still in use, so it could not be updated. Close it and run the command again. ($_)" }
        Start-Sleep -Milliseconds 250
    }
}
Remove-Item $new
if ($page) { $null = & $program --no-open }

# So that "wharfkey" also works in a new terminal.
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$path = [string] $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
if (($path -split ';') -notcontains $folder) {
    $key.SetValue('Path', ($path.TrimEnd(';') + ';' + $folder).TrimStart(';'), 'ExpandString')
    [Environment]::SetEnvironmentVariable('WHARFKEY_SETUP', $null, 'User') # tells Windows that something changed
}
$key.Close()

$admin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) {
    $null = netsh.exe advfirewall firewall delete rule name='Wharfkey agent'
    $null = netsh.exe advfirewall firewall add rule name='Wharfkey agent' dir=in action=allow protocol=TCP localport=9010 program=$program
    if ($LASTEXITCODE -eq 0) { Write-Host 'Opened TCP port 9010 in the Windows firewall for Wharfkey.' }
} else {
    Write-Host 'If Windows asks whether Wharfkey may be reached from the network, allow it.'
}

& $program agent join $Code --startup
if ($LASTEXITCODE -ne 0) { throw 'This machine could not join. The message above says why.' }
