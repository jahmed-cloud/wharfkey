# Runs the one-click installer for real, so only use it on a machine for testing: it changes the
# desktop, the Start menu and the PATH of the user.
param([Parameter(Mandatory)] [string] $Files)
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'This is for the build machine only.' }
function Confirm-That([bool] $Condition, [string] $What) { if (-not $Condition) { throw "Not true: $What" }; "ok  $What" }

$web = Start-Process python -ArgumentList '-m', 'http.server', '8123', '--bind', '127.0.0.1' -WorkingDirectory (Resolve-Path $Files) -PassThru -WindowStyle Hidden
$env:WHARFKEY_SOURCE = 'http://127.0.0.1:8123'; $env:WHARFKEY_SILENT = '1'
for ($i = 0; $i -lt 50; $i++) { try { $null = Invoke-WebRequest "$env:WHARFKEY_SOURCE/SHA256SUMS"; break } catch { Start-Sleep -Milliseconds 200 } }
$program = Join-Path $env:LOCALAPPDATA 'Programs\Wharfkey\wharfkey.exe'
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Wharfkey.lnk'
$before = (Get-Item HKCU:\Environment).GetValue('Path', '', 'DoNotExpandEnvironmentNames')
try {
    & (Join-Path $Files 'Install-Wharfkey.cmd') --port 9403 --no-open
    Confirm-That ($LASTEXITCODE -eq 0) 'the first installation works'
    Confirm-That ((& $program status --port 9403) -match 'is running') 'it runs'
    foreach ($place in 'Desktop', 'Programs') { Confirm-That (Test-Path (Join-Path ([Environment]::GetFolderPath($place)) 'Wharfkey.lnk')) "there is a shortcut in $place" }
    Confirm-That (-not (Test-Path $startup)) 'it does not start at sign-in without being asked'
    # An old shortcut that starts at sign-in, and an update while the program runs.
    Copy-Item (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Wharfkey.lnk') $startup
    & (Join-Path $Files 'Install-Wharfkey.cmd') --port 9403 --no-open
    Confirm-That ($LASTEXITCODE -eq 0) 'the update works'
    Confirm-That ((& $program status --port 9403) -match 'is running') 'it runs again'
    Confirm-That ((New-Object -ComObject WScript.Shell).CreateShortcut($startup).Arguments -match '--sign-in') 'the sign-in shortcut is renewed'
    $after = (Get-Item HKCU:\Environment).GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    Confirm-That ($after.StartsWith($before.TrimEnd(';'))) 'the PATH keeps what it had'
    Confirm-That (@($after -split ';' -eq (Split-Path $program)).Count -eq 1) 'the PATH has the new folder once'
    # Without a connection it must say so, and leave the working program alone.
    $env:WHARFKEY_SOURCE = 'http://127.0.0.1:9'
    & (Join-Path $Files 'Install-Wharfkey.cmd') --port 9403 --no-open
    Confirm-That ($LASTEXITCODE -ne 0) 'a failed download is an error'
    Confirm-That ((& $program status --port 9403) -match 'is running') 'and the old one keeps running'
}
finally { if (Test-Path $program) { & $program stop --port 9403 }; Stop-Process $web }
exit 0
