@echo off
rem Installs Wharfkey for the current user, puts it on the desktop, and opens it.
rem Wharfkey is one program file. It needs no administrator rights and nothing else.
setlocal
title Install Wharfkey
if "%WHARFKEY_SOURCE%"=="" set "WHARFKEY_SOURCE=https://github.com/jahmed-cloud/wharfkey/releases/latest/download"
set "FOLDER=%LOCALAPPDATA%\Programs\Wharfkey"
set "NEW=%FOLDER%\wharfkey-new.exe"
set "EXE=%FOLDER%\wharfkey.exe"

echo.
echo   Installing Wharfkey
echo.
if not exist "%FOLDER%" mkdir "%FOLDER%" || goto failed
powershell -NoProfile -Command "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol = 'Tls12'; Invoke-WebRequest -UseBasicParsing ($env:WHARFKEY_SOURCE + '/wharfkey-windows-x64.exe') -OutFile $env:NEW" || goto failed
rem Compare it with the list of the release, so a damaged download is never installed.
powershell -NoProfile -Command "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol = 'Tls12'; $list = (Invoke-WebRequest -UseBasicParsing ($env:WHARFKEY_SOURCE + '/SHA256SUMS')).Content; if ($list -is [byte[]]) { $list = [Text.Encoding]::ASCII.GetString($list) }; $file = [IO.File]::OpenRead($env:NEW); try { $sum = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($file)).Replace('-', '') } finally { $file.Close() }; if ($list -notmatch ('(?im)^' + $sum + '\s+\*?wharfkey-windows-x64\.exe\s*$')) { Remove-Item $env:NEW; throw 'The downloaded file is damaged. Nothing was installed.' }" || goto failed
"%NEW%" --version >nul || goto failed

rem Stop the version that runs now, and put the new one in its place.
"%NEW%" stop %* >nul
move /y "%NEW%" "%EXE%" >nul || goto failed
"%EXE%" shortcuts %* || goto failed
if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Wharfkey.lnk" "%EXE%" startup on %*

rem So that "wharfkey" also works in a terminal.
powershell -NoProfile -Command "$k = 'HKCU:\Environment'; $p = (Get-Item $k).GetValue('Path', '', 'DoNotExpandEnvironmentNames'); if (($p -split ';') -notcontains $env:FOLDER) { Set-ItemProperty $k Path ($p.TrimEnd(';') + ';' + $env:FOLDER).TrimStart(';') -Type ExpandString; [Environment]::SetEnvironmentVariable('WHARFKEY_SETUP', $null, 'User') }"

"%EXE%" %* || goto failed
if exist "%APPDATA%\npm\wharfkey.cmd" echo   There is also an npm version on this PC. To remove that one: npm uninstall -g wharfkey
echo.
echo   Done. Next time, open Wharfkey from the desktop or the Start menu.
echo.
if "%WHARFKEY_SILENT%"=="" timeout /t 8
exit /b 0

:failed
echo.
echo   Something went wrong. The message above says what.
echo   Help: https://github.com/jahmed-cloud/wharfkey/issues
echo.
if "%WHARFKEY_SILENT%"=="" pause
exit /b 1
