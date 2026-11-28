@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在抓取最新开奖并重算推荐...
node scripts\update.mjs
echo.
echo 完成。日志: data\tracker.log
pause
