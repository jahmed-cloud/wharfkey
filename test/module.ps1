# Starts, asks and stops Wharfkey with the PowerShell module.
param([Parameter(Mandatory)] [string] $Module)
$ErrorActionPreference = 'Stop'
function Confirm-That([bool] $Condition, [string] $What) { if (-not $Condition) { throw "Not true: $What" }; "ok  $What" }

Import-Module (Join-Path (Resolve-Path $Module) 'Wharfkey.psd1') -Force
$version = "$((Get-Module Wharfkey).Version)"
$data = Join-Path ([IO.Path]::GetTempPath()) "wharfkey module $PID"
Confirm-That ((Start-Wharfkey -Port 9402 -NoOpen -DataPath $data) -match 'is running') 'it starts'
$now = Get-Wharfkey -Port 9402
Confirm-That ($now.Running -and $now.Version -eq $version) "version $version answers"
Confirm-That (Test-Path (Join-Path $data 'wharfkey.log')) 'it uses the chosen folder'
if ($env:OS -eq 'Windows_NT') {
    $env:WHARFKEY_SHORTCUT_DIR = $data
    New-WharfkeyShortcut -Port 9402 -DataPath $data
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $data 'Wharfkey.lnk'))
    Confirm-That ((Split-Path $link.TargetPath -Leaf) -eq 'wharfkey.exe') 'the shortcut opens the program'
}
Confirm-That ((Stop-Wharfkey -Port 9402) -match 'stopped') 'it stops'
Confirm-That (-not (Get-Wharfkey -Port 9402).Running) 'and is gone'
if ($env:CI) {
    # Listens on the network, so not on somebody's own PC.
    Confirm-That ((@(Start-WharfkeyAgent -Port 9412 -DataPath $data) -join ' ') -match 'wk1-\S{60,}') 'the agent starts and shows a join code'
    Confirm-That ((Stop-WharfkeyAgent -DataPath $data) -match 'stopped') 'and stops again'
}
$message = try { Start-Wharfkey -Port 9402 -NoOpen -DataPath (Join-Path $data 'wharfkey.log') } catch { "$_" }
Confirm-That ($message -and $message -notmatch 'is running') "a problem is explained: $message"
exit 0
