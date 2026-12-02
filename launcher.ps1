# Freecash Control Center — Windows launcher
# Usage: .\launcher.ps1 start | stop | restart | status

param(
    [Parameter(Position = 0)]
    [ValidateSet("start", "stop", "restart", "status")]
    [string]$Action = "start"
)

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidFile = Join-Path $Dir ".dashboard.pid"
$LogFile = Join-Path $Dir "dashboard.log"

function Get-PythonExe {
    $candidates = @(
        (Join-Path $Dir "venv\Scripts\python.exe"),
        (Join-Path $Dir ".venv\Scripts\python.exe")
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) {
            try {
                & $c -c "import flask" 2>$null
                if ($LASTEXITCODE -eq 0) { return $c }
            } catch {}
        }
    }
    foreach ($cmd in @("python", "py")) {
        if (Get-Command $cmd -ErrorAction SilentlyContinue) {
            try {
                & $cmd -c "import flask" 2>$null
                if ($LASTEXITCODE -eq 0) { return (Get-Command $cmd).Source }
            } catch {}
        }
    }
    return $null
}

$Python = Get-PythonExe
if (-not $Python) {
    Write-Host "No Python with Flask found." -ForegroundColor Red
    Write-Host "Run: python -m venv venv; .\venv\Scripts\Activate.ps1; pip install -r requirements.txt"
    exit 1
}

$HostAddr = if ($env:HOST) { $env:HOST } else { "127.0.0.1" }
$Port = if ($env:PORT) { $env:PORT } else { "5050" }

switch ($Action) {
    "start" {
        if (Test-Path $PidFile) {
            $oldPid = Get-Content $PidFile -ErrorAction SilentlyContinue
            if ($oldPid -and (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {
                Write-Host "Control Center already running (PID: $oldPid)"
                exit 0
            }
        }
        Write-Host "Starting Freecash Control Center on ${HostAddr}:${Port}..."
        Write-Host "Using: $Python"
        $proc = Start-Process -FilePath $Python `
            -ArgumentList @("$Dir\app.py", "--host", $HostAddr, "--port", $Port) `
            -WorkingDirectory $Dir `
            -PassThru
        $healthy = $false
        for ($i = 0; $i -lt 10; $i++) {
            Start-Sleep -Seconds 1
            try {
                $null = Invoke-RestMethod "http://${HostAddr}:${Port}/api/health" -TimeoutSec 2
                $healthy = $true
                break
            } catch {}
        }
        if ($healthy) {
            if ($proc -and -not $proc.HasExited) {
                $proc.Id | Set-Content $PidFile
            }
            Write-Host "Running at http://${HostAddr}:${Port}"
        } else {
            if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
            Write-Host "Failed to start. Run in foreground to see errors:" -ForegroundColor Red
            Write-Host "  python app.py --host $HostAddr --port $Port"
            exit 1
        }
    }
    "stop" {
        if (Test-Path $PidFile) {
            $pid = [int](Get-Content $PidFile)
            Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue
            Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
            Write-Host "Stopped (PID: $pid)"
        } else {
            Write-Host "Not running (no PID file)"
        }
    }
    "restart" {
        & $MyInvocation.MyCommand.Path stop
        Start-Sleep -Seconds 1
        & $MyInvocation.MyCommand.Path start
    }
    "status" {
        if (Test-Path $PidFile) {
            $pid = Get-Content $PidFile
            if (Get-Process -Id $pid -ErrorAction SilentlyContinue) {
                Write-Host "Running (PID: $pid) -> http://${HostAddr}:${Port}"
                try {
                    Invoke-RestMethod "http://${HostAddr}:${Port}/api/health" | ConvertTo-Json
                } catch {
                    Write-Host "Health check failed: $_"
                }
            } else {
                Write-Host "Not running"
            }
        } else {
            Write-Host "Not running"
        }
    }
}
