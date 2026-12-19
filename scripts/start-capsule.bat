@echo off
chcp 65001 >nul
setlocal
wscript //nologo "%~dp0..\daemon\start-capsule.vbs"
