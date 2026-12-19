@echo off
chcp 65001 >nul
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] 未检测到 Node.js（需要 >= 22.0.0）。请先安装 Node.js 并加入 PATH。
  pause
  exit /b 1
)
node "%~dp0..\mcp\launch-chrome.mjs"
pause
