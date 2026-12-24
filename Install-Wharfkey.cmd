@echo off
rem Installs Wharfkey for the current user, puts it on the desktop, and opens it.
rem Needs no administrator rights, except when Node.js has to be installed first.
setlocal
title Install Wharfkey
if "%WHARFKEY_SOURCE%"=="" set "WHARFKEY_SOURCE=https://github.com/jahmed-cloud/wharfkey/releases/latest/download/wharfkey.tgz"
set "PATH=%PATH%;%ProgramFiles%\nodejs;%APPDATA%\npm"

echo.
echo   Installing Wharfkey
echo.

call :check_node
if not errorlevel 1 goto install

echo   Wharfkey needs Node.js 20 or newer. Windows will install it now.
echo.
where winget >nul 2>nul
if errorlevel 1 goto no_winget
winget install --exact --id OpenJS.NodeJS.LTS
call :check_node
if errorlevel 1 goto no_node

:install
rem Not "if errorlevel 1": npm also ends with negative error codes.
call npm install --global "%WHARFKEY_SOURCE%" || goto failed
call npm prefix --global >"%TEMP%\wharfkey-prefix.txt"
set /p PREFIX=<"%TEMP%\wharfkey-prefix.txt"
del "%TEMP%\wharfkey-prefix.txt"
call "%PREFIX%\wharfkey.cmd" shortcuts
call "%PREFIX%\wharfkey.cmd" stop >nul
call "%PREFIX%\wharfkey.cmd" %* || goto failed
echo.
echo   Done. Next time, open Wharfkey from the desktop or the Start menu.
echo.
if "%WHARFKEY_SILENT%"=="" timeout /t 8
exit /b 0

:check_node
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)" >nul 2>nul
exit /b %errorlevel%

:no_winget
echo   Please install Node.js from https://nodejs.org and run this file again.
goto stop
:no_node
echo   Node.js is not ready yet. Close this window and run this file again.
goto stop
:failed
echo.
echo   Something went wrong. The message above says what.
echo   Help: https://github.com/jahmed-cloud/wharfkey/issues
:stop
echo.
if "%WHARFKEY_SILENT%"=="" pause
exit /b 1
