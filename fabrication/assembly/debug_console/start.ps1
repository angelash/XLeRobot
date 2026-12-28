param([switch]$OpenBrowser)
$ErrorActionPreference = 'Stop'
$consoleDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = (Resolve-Path (Join-Path $consoleDir '..\..\..')).Path
$python = Join-Path $repo '.venv-debug\Scripts\python.exe'
function Confirm-HardwareOwner {
    $health = Invoke-RestMethod 'http://127.0.0.1:8765/api/owner-health' -TimeoutSec 2
    if (-not $health.owner_alive) { throw '8765 硬件采集线程未运行，请检查控制台日志。' }
    if (-not $health.telemetry_fresh) { Write-Warning '控制服务已运行，尚无完整新遥测。' }
}
if (-not (Test-Path -LiteralPath $python)) { throw '缺少 .venv-debug，请按 README 初始化只读调试环境。' }
$listener = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
if ($listener) {
    try { $status = Invoke-RestMethod 'http://127.0.0.1:8765/api/status' -TimeoutSec 3 }
    catch {
        # A just-stopped process can leave a stale listener observation briefly.
        Start-Sleep -Milliseconds 250
        $listener = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
        if ($listener) { throw '8765仍有监听但HTTP未响应；请检查占用进程，不会强制释放。' }
    }
    if ($listener -and $status.version -notmatch '^[234]\.\d') {
        throw '8765 正运行旧版或其他服务。请先运行同目录 stop.ps1，再启动。'
    }
    if ($listener) { Confirm-HardwareOwner }
}
if (-not $listener) {
    $stdout = Join-Path $consoleDir 'server.stdout.log'
    $stderr = Join-Path $consoleDir 'server.stderr.log'
    $process = Start-Process -FilePath $python -ArgumentList @('-m','uvicorn','fabrication.assembly.debug_console.app:app','--host','127.0.0.1','--port','8765','--log-level','warning') -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    Set-Content -LiteralPath (Join-Path $consoleDir 'server.pid') -Value $process.Id -Encoding ascii
    $healthy = $false
    foreach ($attempt in 1..20) {
        Start-Sleep -Milliseconds 250
        try { Confirm-HardwareOwner; $healthy = $true; break } catch { }
    }
    if (-not $healthy) { throw '调试控制台未能在 8765 端口启动，请查看 server.stderr.log。' }
}
$url = 'http://127.0.0.1:8765'
Write-Output $url
if ($OpenBrowser) { Start-Process $url }
