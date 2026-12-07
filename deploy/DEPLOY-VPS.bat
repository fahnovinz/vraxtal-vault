@echo off
title Brankas - Deploy ke VPS
cd /d "%~dp0.."
echo.
echo  Brankas - Deploy ke VPS
echo  =======================
echo.
set /p VPS_IP="Masukkan IP VPS: "
set /p HOSTNAME="Masukkan subdomain (contoh: brankas.vraxtal.site): "
if "%HOSTNAME%"=="" set HOSTNAME=brankas.vraxtal.site
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy-ke-vps.ps1" -VpsIp %VPS_IP% -Hostname %HOSTNAME% -SetupTunnel
echo.
pause
