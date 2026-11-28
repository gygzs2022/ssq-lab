# 可选: 注册 Windows 计划任务, 让跟踪器每天 21:30 自动抓取一次 (无需保持窗口打开)
# 用法: powershell -ExecutionPolicy Bypass -File scripts\install_windows_task.ps1
# 卸载: schtasks /Delete /TN "SSQTracker" /F
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$nodePath = (Get-Command node).Source
if (-not $nodePath) { Write-Error "未找到 node, 请先安装 Node.js"; exit 1 }

$action = 'cmd /c cd /d "' + $root + '" && "' + $nodePath + '" scripts\update.mjs --quiet'
schtasks /Create /TN "SSQTracker" /SC WEEKLY /D MON,TUE,WED,THU,FRI,SAT,SUN /ST 21:30 /TR $action /F | Out-Null
Write-Host "已注册计划任务 SSQTracker: 每天 21:30 运行 scripts\update.mjs --quiet"
Write-Host ("日志: " + $root + "\data\tracker.log")
Write-Host '卸载: schtasks /Delete /TN "SSQTracker" /F'
