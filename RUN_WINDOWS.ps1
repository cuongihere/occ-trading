# Windows PowerShell 5.1 portable supervisor. The server requests a restart with exit code 75.
$ErrorActionPreference = 'Stop'
$headless = $env:OCC_NO_BROWSER -eq '1'
$env:DATA_DIR = Join-Path $PSScriptRoot 'data'
$logDir = Join-Path $env:DATA_DIR 'logs'
$lastBrowserOpen = $null
$exitStatus = 0
$ownsMutex = $false

function Write-LaunchLog([string]$message) {
    Add-Content -LiteralPath (Join-Path $logDir 'launcher.log') -Encoding UTF8 -ErrorAction SilentlyContinue -Value ("{0:O}  {1}" -f [DateTimeOffset]::Now, $message)
}

function Test-DashboardReady {
    try {
        $status = Invoke-RestMethod -Uri "$baseUrl/api/app/status" -UseBasicParsing -TimeoutSec 2
        return $status.app -eq 'occ-futures' -and $status.state -eq 'running' -and [bool]$status.instanceId
    } catch { return $false }
}

function Open-Dashboard {
    if ($headless) { return }
    # Coalesce a double-click while Windows is opening the first tab.
    if ($lastBrowserOpen -and $lastBrowserOpen.Elapsed.TotalSeconds -lt 5) { return }
    try {
        Start-Process -FilePath $appUrl -ErrorAction Stop
        $script:lastBrowserOpen = [Diagnostics.Stopwatch]::StartNew()
        Write-LaunchLog "Opened $appUrl in the default browser."
    } catch {
        Write-LaunchLog "Open the dashboard at $appUrl. $($_.Exception.Message)"
    }
}

try {
    [void][IO.Directory]::CreateDirectory($logDir)
    $port = if ($env:PORT) { [int]$env:PORT } else { 8080 }
    if ($port -lt 1 -or $port -gt 65535) { throw 'Invalid PORT.' }
    $env:PORT = "$port"
    $baseUrl = "http://127.0.0.1:$port"
    $appUrl = "$baseUrl/binance"
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $folderHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($PSScriptRoot.ToUpperInvariant()))).Replace('-', '')
    } finally { $sha.Dispose() }
    $name = "Local\OCC-Futures-$folderHash"
    $focus = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset, "$name-Focus")
    $mutex = [Threading.Mutex]::new($false, $name)
    try { $ownsMutex = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { [void]$focus.Set(); return }

    $env:OCC_SUPERVISED = '1'
    $bootstrap = Join-Path $PSScriptRoot 'BOOTSTRAP_RUNTIME.ps1'
    $node = Join-Path $PSScriptRoot 'runtime\node.exe'
    $stdout = Join-Path $logDir 'server.log'
    $stderr = Join-Path $logDir 'server-errors.log'
    $openWhenReady = -not $headless
    do {
        Write-LaunchLog "Starting OCC server on $baseUrl"
        # Check for a legacy launcher or another application already on this port.
        $probe = [Net.Sockets.TcpClient]::new()
        try {
            $connect = $probe.BeginConnect([Net.IPAddress]::Loopback, $port, $null, $null)
            if ($connect.AsyncWaitHandle.WaitOne(300) -and $probe.Connected) {
                throw "Port $port is already in use. Close the previous server before starting OCC."
            }
        } finally { $probe.Close() }
        & $bootstrap *> (Join-Path $logDir 'bootstrap.log')
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $node -PathType Leaf)) { throw 'Portable Node.js bootstrap failed. See bootstrap.log.' }
        foreach ($log in @($stdout, $stderr)) {
            if (Test-Path -LiteralPath $log) { Move-Item -LiteralPath $log -Destination "$log.previous" -Force }
        }
        $server = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
        # Retain the OS handle even if the child exits immediately on a syntax error.
        $null = $server.Handle
        while (-not $server.WaitForExit(300)) {
            if ($focus.WaitOne(0) -and -not $headless) { $openWhenReady = $true }
            if ($openWhenReady -and (Test-DashboardReady)) { Open-Dashboard; $openWhenReady = $false }
        }
        $server.WaitForExit()
        $serverExit = $server.ExitCode
        $server.Dispose()
        Write-LaunchLog "Server exited with code $serverExit"
    } while ($serverExit -eq 75)
    if ($serverExit -ne 0) { throw "Server exited with code $serverExit. See server-errors.log." }
} catch {
    $detail = $_.Exception.Message
    try { Write-LaunchLog $detail } catch {}
    if (-not $headless) {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show("$detail`n`nDiagnostics: $logDir", 'OCC Futures')
    }
    $exitStatus = 1
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
    if ($focus) { $focus.Dispose() }
}
exit $exitStatus
