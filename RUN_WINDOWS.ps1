# Windows PowerShell 5.1 portable supervisor. The server requests a restart with exit code 75.
$ErrorActionPreference = 'Stop'
$headless = $env:OCC_NO_BROWSER -eq '1'
$env:DATA_DIR = Join-Path $PSScriptRoot 'data'
$logDir = Join-Path $env:DATA_DIR 'logs'
$ownedBrowser = $null
$browserPath = $null
$lastBrowserLaunch = [DateTime]::MinValue
$profileArg = '--user-data-dir="' + (Join-Path $env:DATA_DIR 'app-browser-profile') + '"'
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

function Find-BrowserPath {
    foreach ($installDir in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)) {
        if (-not $installDir) { continue }
        foreach ($exe in @('Microsoft\Edge\Application\msedge.exe', 'Google\Chrome\Application\chrome.exe', 'CocCoc\Browser\Application\browser.exe')) {
            $candidate = Join-Path $installDir $exe
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
}

function Get-OwnedBrowser {
    if ($ownedBrowser -and -not $ownedBrowser.HasExited) { return $ownedBrowser }
    # Chromium can hand its launch to a surviving OCC profile process. Its exact
    # executable, profile and app URL distinguish it from an ordinary browser.
    if (-not $browserPath) { return }
    $exeName = [IO.Path]::GetFileName($browserPath)
    $entries = Get-CimInstance Win32_Process -Filter "Name='$exeName'" -ErrorAction SilentlyContinue
    foreach ($entry in $entries) {
        if ($entry.ExecutablePath -eq $browserPath -and $entry.CommandLine -and
            $entry.CommandLine.Contains($profileArg) -and $entry.CommandLine.Contains("--app=$appUrl") -and
            -not $entry.CommandLine.Contains('--type=')) {
            return Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
        }
    }
}

function Open-Dashboard {
    if ($headless) { return }
    try {
        if ($browserPath) {
            $existing = Get-OwnedBrowser
            if ($existing) {
                $existing.Refresh()
                if ($existing.MainWindowHandle -ne 0) {
                    [void](New-Object -ComObject WScript.Shell).AppActivate($existing.Id)
                    return
                }
                # A repeated double-click may arrive before Chromium creates the first window.
                if (([DateTime]::UtcNow - $lastBrowserLaunch).TotalSeconds -lt 5) { return }
            }
            $argsLine = "$profileArg --app=$appUrl --no-first-run --no-default-browser-check --disable-background-mode"
            $script:lastBrowserLaunch = [DateTime]::UtcNow
            $newWindow = Start-Process -FilePath $browserPath -ArgumentList $argsLine -PassThru
            if (-not $newWindow.WaitForExit(1000)) { $script:ownedBrowser = $newWindow; return }
            if (Get-OwnedBrowser) { return }
        }
    } catch { Write-LaunchLog "Dedicated window: $($_.Exception.Message)" }
    try { Start-Process $appUrl } catch { Write-LaunchLog "Open the dashboard at $appUrl. $($_.Exception.Message)" }
}

function Close-Dashboard {
    if ($headless) { return }
    $window = Get-OwnedBrowser
    if (-not $window -or $window.HasExited) { return }
    # Only the browser process launched with OCC's dedicated profile is eligible.
    try {
        [void]$window.CloseMainWindow()
        if (-not $window.WaitForExit(4000)) { $window.Kill(); $window.WaitForExit() }
    } catch {
        if (-not $window.HasExited) { throw }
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
    if (-not $headless) { $browserPath = Find-BrowserPath }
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
    Close-Dashboard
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
