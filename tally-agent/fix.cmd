@echo off
title Margyn repair
set "R=%LOCALAPPDATA%\Programs\margyn-tally-agent-gui"
set "D=%R%\resources\tally-agent"
set "T=%TEMP%\margyn-fix"
set "U=https://raw.githubusercontent.com/Margyn-Labs/reflectional/1dff40c1061f27382308966b3eded28c8f48ad56/tally-agent"
echo Repairing Margyn. Please wait...
if not exist "%D%\config.js" goto notfound
if not exist "%T%" mkdir "%T%"
for %%F in (config.js tallyClient.js package.json) do curl.exe -sSfL -o "%T%\%%F" "%U%/%%F" || goto nonet
taskkill /F /T /IM "Margyn Tally Agent.exe" >nul 2>&1
ping -n 3 127.0.0.1 >nul
for %%F in (config.js tallyClient.js package.json) do copy /Y "%T%\%%F" "%D%\%%F" >nul || goto nocopy
if exist "%APPDATA%\Margyn\tally-agent.json" del /F /Q "%APPDATA%\Margyn\tally-agent.json"
start "" "%R%\Margyn Tally Agent.exe"
echo.
echo DONE. Margyn is repaired and open. Now enter the pairing code.
goto end
:notfound
echo STOPPED: Margyn is not installed for this Windows user. Nothing was changed.
goto end
:nonet
echo STOPPED: could not download the repair. Check the internet. Nothing was changed.
goto end
:nocopy
echo STOPPED: could not replace the files. Send a photo of this window.
:end
echo.
pause
