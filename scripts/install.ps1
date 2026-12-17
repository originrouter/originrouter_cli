param(
    [string]$Release = $(if ($env:ORIGINROUTER_RELEASE) { $env:ORIGINROUTER_RELEASE } else { "latest" }),
    [switch]$Yes,
    [switch]$NoProxy,
    [switch]$WithAgy,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PackageName = "@originrouter/cli"
$MinimumNodeMajor = 22

if ($Release -notmatch '^(latest|\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$') {
    Write-Error "Invalid release: $Release. Expected latest or a semantic version."
    exit 1
}

# Environment proxies win. -NoProxy controls the optional LiteLLM runtime;
# ORIGINROUTER_NO_PROXY=1 independently disables OS network-proxy discovery.
function Initialize-InstallerProxyEnvironment {
    if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:ALL_PROXY) { return }
    if ($env:ORIGINROUTER_NO_PROXY -eq '1') { return }
    if ($env:ORIGINROUTER_PROXY) {
        if ($env:ORIGINROUTER_PROXY -match '^https?://') {
            $env:HTTP_PROXY = $env:ORIGINROUTER_PROXY
            $env:HTTPS_PROXY = $env:ORIGINROUTER_PROXY
        } elseif ($env:ORIGINROUTER_PROXY -match '^socks(5h?)?://') {
            $env:ALL_PROXY = $env:ORIGINROUTER_PROXY
        } else { throw 'ORIGINROUTER_PROXY requires a complete supported proxy URL.' }
        return
    }
    try {
        $settings = Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings"
        if (-not $settings.ProxyEnable) { return }
        $server = $settings.ProxyServer
        if (-not $server) { return }
        if ($server -notmatch '=') {
            $url = if ($server -match '://') { $server } else { "http://$server" }
            $env:HTTP_PROXY = $env:HTTPS_PROXY = $url
        } else {
            foreach ($part in $server.Split(';')) {
                if ($part.Trim() -match '^(http|https|socks)=(.+)$') {
                    $kind = $Matches[1]
                    $value = $Matches[2]
                    $scheme = if ($kind -eq 'socks') { 'socks5h' } else { 'http' }
                    $url = if ($value -match '://') { $value } else { "${scheme}://$value" }
                    $key = if ($kind -eq 'socks') { 'ALL_PROXY' } else { "${kind}_proxy" }
                    [Environment]::SetEnvironmentVariable($key, $url, 'Process')
                }
            }
        }
        $bypass = @('localhost', '127.0.0.1', '::1')
        if ($env:NO_PROXY) { $bypass += $env:NO_PROXY.Split(',') }
        if ($settings.PSObject.Properties['ProxyOverride'] -and $settings.ProxyOverride) {
            $bypass += @($settings.ProxyOverride.Split(';') | Where-Object { $_ -and $_ -ne '<local>' } | ForEach-Object { $_ -replace '^\*\.', '.' })
        }
        $env:NO_PROXY = ($bypass | Select-Object -Unique) -join ','
    } catch { }
}

$installerPreviousProxyEnvironment = @{}
foreach ($proxyKey in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY')) {
    $installerPreviousProxyEnvironment[$proxyKey] = [Environment]::GetEnvironmentVariable($proxyKey, 'Process')
}
$installerPreviousWebProxy = [System.Net.WebRequest]::DefaultWebProxy
try {
Initialize-InstallerProxyEnvironment

# Windows PowerShell 5.1 web requests do not consistently consume proxy env
# variables. Bridge HTTP(S) proxy settings into this installer's .NET client.
# npm and all child processes receive the same environment values.
$installerHttpProxy = if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } else { $env:HTTP_PROXY }
if ($installerHttpProxy -and $installerHttpProxy -match '^https?://') {
    $installerProxyUri = [Uri]$installerHttpProxy
    $installerWebProxy = [System.Net.WebProxy]::new($installerProxyUri)
    $installerWebProxy.BypassList = @('^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(/|$)')
    if ($installerProxyUri.UserInfo) {
        $proxyCredentialParts = $installerProxyUri.UserInfo.Split([char[]]':', 2)
        $proxyUsername = [Uri]::UnescapeDataString($proxyCredentialParts[0])
        $proxyPassword = if ($proxyCredentialParts.Length -gt 1) { [Uri]::UnescapeDataString($proxyCredentialParts[1]) } else { '' }
        $installerWebProxy.Credentials = [System.Net.NetworkCredential]::new($proxyUsername, $proxyPassword)
    }
    if ($env:NO_PROXY -eq '*') { $installerWebProxy = $null }
    [System.Net.WebRequest]::DefaultWebProxy = $installerWebProxy
}

function Stop-WithNodeGuidance([string]$Message) {
    Write-Error "$Message`nInstall Node.js from https://nodejs.org/en/download and run this command again. The Node.js installer includes npm."
    exit 1
}

$script:InlineStatusLength = 0

function Write-InlineStatus([string]$Text) {
    if ($Text.Length -gt 110) { $Text = $Text.Substring(0, 110) }
    $padding = [Math]::Max(0, $script:InlineStatusLength - $Text.Length)
    Write-Host -NoNewline ("`r{0}{1}" -f $Text, (" " * $padding))
    $script:InlineStatusLength = $Text.Length
}

function Clear-InlineStatus {
    if ($script:InlineStatusLength -gt 0) {
        Write-Host -NoNewline ("`r{0}`r" -f (" " * $script:InlineStatusLength))
        $script:InlineStatusLength = 0
    }
}

function Expand-ZipWithProgress([string]$ZipPath, [string]$DestinationPath, [string]$Activity) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    $total = $zip.Entries.Count
    $done = 0
    $frames = @("|", "/", "-", "\")
    $frameIndex = 0
    $lastRendered = [DateTime]::MinValue
    $fullDest = [System.IO.Path]::GetFullPath($DestinationPath)
    $safePrefix = $fullDest.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    try {
        foreach ($entry in $zip.Entries) {
            $targetPath = [System.IO.Path]::GetFullPath((Join-Path $DestinationPath $entry.FullName))
            if (-not $targetPath.StartsWith($safePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "The archive contains an unsafe path: $($entry.FullName)"
            }
            if ($entry.FullName.EndsWith("/") -or [string]::IsNullOrEmpty($entry.Name)) {
                [System.IO.Directory]::CreateDirectory($targetPath) | Out-Null
            } else {
                $parent = Split-Path -Path $targetPath -Parent
                if (-not (Test-Path -LiteralPath $parent)) {
                    [System.IO.Directory]::CreateDirectory($parent) | Out-Null
                }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)
            }
            $done++
            if (((Get-Date) - $lastRendered).TotalMilliseconds -ge 100) {
                $lastRendered = Get-Date
                $pct = if ($total -gt 0) { [int](100 * $done / $total) } else { 100 }
                Write-InlineStatus ("{0}: {1}/{2} files ({3}%) {4}" -f $Activity, $done, $total, $pct, $frames[$frameIndex])
                $frameIndex = ($frameIndex + 1) % $frames.Count
            }
        }
        Clear-InlineStatus
    } finally {
        $zip.Dispose()
    }
}

function Read-WebFileWithProgress([string]$Url, [string]$OutPath, [string]$Activity) {
    # Single-threaded copy loop: no event handlers, which crash Windows
    # PowerShell 5.1 when they fire on .NET thread-pool threads.
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromMinutes(30)
    $fileStream = $null
    $contentStream = $null
    try {
        $response = $client.GetAsync($Url, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        if (-not $response.IsSuccessStatusCode) {
            throw "Download failed with HTTP $($response.StatusCode): $Url"
        }
        $contentStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $total = $response.Content.Headers.ContentLength
        $fileStream = [System.IO.File]::Create($OutPath)
        $buffer = New-Object byte[] 81920
        $received = [long]0
        $frames = @("|", "/", "-", "\")
        $frameIndex = 0
        $lastRendered = [DateTime]::MinValue
        while (($read = $contentStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $fileStream.Write($buffer, 0, $read)
            $received += $read
            if (((Get-Date) - $lastRendered).TotalMilliseconds -ge 100) {
                $lastRendered = Get-Date
                if ($total) {
                    $pct = [int](100 * $received / $total)
                    Write-InlineStatus ("{0}: {1:N1} / {2:N1} MB ({3}%) {4}" -f $Activity, ($received / 1MB), ($total / 1MB), $pct, $frames[$frameIndex])
                } else {
                    Write-InlineStatus ("{0}: {1:N1} MB {2}" -f $Activity, ($received / 1MB), $frames[$frameIndex])
                }
                $frameIndex = ($frameIndex + 1) % $frames.Count
            }
        }
        Clear-InlineStatus
    } finally {
        if ($null -ne $fileStream) { $fileStream.Dispose() }
        if ($null -ne $contentStream) { $contentStream.Dispose() }
        $client.Dispose()
    }
}

function Resolve-Executable([string]$CommandName) {
    $ext = [System.IO.Path]::GetExtension($CommandName)
    if ($ext -and ($ext -ieq ".exe" -or $ext -ieq ".cmd" -or $ext -ieq ".bat")) {
        $direct = Get-Command -Name $CommandName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $direct) { return $direct.Source }
        return $null
    }
    foreach ($suffix in @(".exe", ".cmd", ".bat")) {
        $app = Get-Command -Name "$CommandName$suffix" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $app) { return $app.Source }
    }
    $fallback = Get-Command -Name $CommandName -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $fallback) { return $null }
    $source = $fallback.Source
    if ($source -and [System.IO.Path]::GetExtension($source) -ieq ".ps1") {
        $siblingCmd = Join-Path (Split-Path -Path $source -Parent) "$CommandName.cmd"
        if (Test-Path -LiteralPath $siblingCmd) { return $siblingCmd }
        return $null
    }
    return $source
}

function Write-PowerShellPolicyNoticeIfRestricted {
    try {
        $effective = Get-ExecutionPolicy
        if ($effective -notin @("Restricted", "AllSigned", "Undefined")) { return }
        $gpoLocked = Get-ExecutionPolicy -List | Where-Object {
            $_.Scope -in @("MachinePolicy", "UserPolicy") -and $_.ExecutionPolicy -in @("Restricted", "AllSigned")
        }
    } catch {
        return
    }

    if ($gpoLocked) {
        Write-Host "! Note: Windows PowerShell execution policy is restricted by organization Group Policy ($effective)."
    } else {
        Write-Host "! Note: Windows PowerShell execution policy is currently $effective."
    }
    Write-Host '  `originrouter`, `originrouter claude`, `originrouter codex`, and the background service already work normally.'
    if ($gpoLocked) {
        Write-Host '  If you need to invoke npm or agent CLIs directly outside OriginRouter, add `.cmd` (for example: `npm.cmd`, `claude.cmd`, `codex.cmd`).'
    } else {
        Write-Host '  Only bare PowerShell commands (`npm`, `claude`, `codex`) and PowerShell tab completion are blocked by Windows.'
        Write-Host ('  Optional {0} allow local scripts for your user:' -f [char]0x2014)
        Write-Host '    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned'
    }
}

function Stop-PreviousOriginRouterService {
    param(
        [string]$PackageRoot = '',
        [string]$StateDir = $(if ($env:ORIGINROUTER_HOME) { $env:ORIGINROUTER_HOME } else { Join-Path $env:USERPROFILE '.originrouter' }),
        [string]$TaskName = 'OriginRouterDaemon'
    )
    # Stop before replacing files in an active slot. Keep this independent of the
    # installed CLI so it can recover versions whose service stop was broken.
    try {
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $task = $scheduler.GetFolder('\').GetTask($TaskName)
        if ($task) { $task.Stop(0) }
    } catch { }
    $statePath = Join-Path $StateDir 'daemon.state.json'
    $legacyPid = 0
    if (Test-Path -LiteralPath $statePath) {
        try { $legacyPid = [int]((Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json).pid) } catch { }
    }
    $escapedStateDir = [regex]::Escape($StateDir.TrimEnd('\'))
    $homeMarkerPattern = '--originrouter-service-home\s+(?:"' + $escapedStateDir + '\\?"|' + $escapedStateDir + '\\?(?=\s|$))'
    $cli = if ($PackageRoot) { Join-Path $PackageRoot 'bin\originrouter.js' } else { $null }
    $allOwned = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and $_.CommandLine -match '(?:^|\s)daemon(?:-supervisor)?(?:\s|$)' -and
        (($_.CommandLine -match $homeMarkerPattern) -or
         ($legacyPid -gt 0 -and $_.ProcessId -eq $legacyPid -and
          (($cli -and $_.CommandLine.IndexOf($cli, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
           ($_.CommandLine -match '(?:originrouter\.js|launcher\.cjs)'))))
    })
    $owned = if ($allOwned.Count -gt 0) {
        @($allOwned | Sort-Object -Property @{
            Expression = { if ($_.CommandLine -match '(?:^|\s)daemon-supervisor(?:\s|$)') { 0 } else { 1 } }
        })
    } else {
        @()
    }
    $taskkillExe = if ($env:WINDIR) { Join-Path $env:WINDIR 'System32\taskkill.exe' } else { 'taskkill.exe' }
    foreach ($item in $owned) {
        if ($null -eq $item) { continue }
        $current = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $item.ProcessId) -ErrorAction SilentlyContinue
        if (-not $current -or $current.CreationDate -ne $item.CreationDate) { continue }
        $process = $null
        try {
            $process = [Diagnostics.Process]::GetProcessById([int]$item.ProcessId)
            if ($process.HasExited) { continue }
            # The process can exit between HasExited and taskkill. Its handle
            # is the final check; a "process not found" stderr is harmless.
            $savedPreference = $ErrorActionPreference
            try {
                $ErrorActionPreference = 'Continue'
                & $taskkillExe /PID $item.ProcessId /T /F 2>&1 | Out-Null
            } finally { $ErrorActionPreference = $savedPreference }
            if (-not $process.WaitForExit(5000)) { throw "Previous OriginRouter daemon PID $($item.ProcessId) did not exit within 5000ms." }
        } catch [ArgumentException] { }
        finally { if ($process) { $process.Dispose() } }
    }
    if (Test-Path -LiteralPath $statePath) { Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue }
}

function Invoke-WithSpinner {
    param(
        [string]$FilePath,
        [string[]]$ArgumentList = @(),
        [string]$Activity,
        [int]$TimeoutSeconds = 900
    )
    $outLog = [System.IO.Path]::GetTempFileName()
    $errLog = [System.IO.Path]::GetTempFileName()
    $frames = @("|", "/", "-", "\")
    $frameIndex = 0
    $proc = $null
    try {
        # Run through cmd.exe with file redirection: Start-Process on a .cmd
        # child returns an unreliable (often null) ExitCode on Windows
        # PowerShell 5.1, so cmd owns the batch file and the redirection.
        $quotedArgs = ($ArgumentList | ForEach-Object { '"' + ($_ -replace '"', '') + '"' }) -join " "
        $cmdLine = '""{0}" {1} > "{2}" 2> "{3}""' -f $FilePath, $quotedArgs, $outLog, $errLog
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = if ($env:ComSpec) { $env:ComSpec } else { Join-Path $env:WINDIR 'System32\cmd.exe' }
        $psi.Arguments = "/d /s /c $cmdLine"
        # Push-Location only updates PowerShell's logical location, not Win32
        # [Environment]::CurrentDirectory. Pass it explicitly so child processes
        # never inherit C:\Windows\System32 from an elevated terminal.
        $currentProviderPath = (Get-Location).ProviderPath
        if ($currentProviderPath -and (Test-Path -LiteralPath $currentProviderPath)) {
            $psi.WorkingDirectory = $currentProviderPath
        }
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
        while (-not $proc.HasExited) {
            if ([DateTime]::UtcNow -ge $deadline) { throw "$Activity timed out after $TimeoutSeconds seconds." }
            $frameIndex = ($frameIndex + 1) % $frames.Count
            Write-InlineStatus ("{0}... {1}" -f $Activity, $frames[$frameIndex])
            Start-Sleep -Milliseconds 120
        }
        $proc.WaitForExit()
        $exitCode = $proc.ExitCode
        Clear-InlineStatus
        if ($exitCode -ne 0) {
            Write-Host "==> $FilePath exited with code $exitCode"
            $errText = Get-Content -LiteralPath $errLog -Raw -ErrorAction SilentlyContinue
            if ($errText) { Write-Host $errText.TrimEnd() }
            $outText = Get-Content -LiteralPath $outLog -Raw -ErrorAction SilentlyContinue
            if ($outText) { Write-Host $outText.TrimEnd() }
        }
        return $exitCode
    } finally {
        # A timeout, exception or Ctrl+C must not leave npm/setup descendants
        # running after the installer has released its installation lock.
        if ($null -ne $proc) {
            try {
                if (-not $proc.HasExited) {
                    $killInfo = New-Object System.Diagnostics.ProcessStartInfo
                    $killInfo.FileName = Join-Path $env:WINDIR 'System32\taskkill.exe'
                    $killInfo.Arguments = '/PID ' + $proc.Id + ' /T /F'
                    $killInfo.UseShellExecute = $false
                    $killInfo.CreateNoWindow = $true
                    $killer = [System.Diagnostics.Process]::Start($killInfo)
                    try {
                        if (-not $killer.WaitForExit(10000)) { throw 'Timed out terminating the installer process tree.' }
                        if (-not $proc.WaitForExit(5000)) { throw 'The installer process is still running after cleanup.' }
                    } finally { $killer.Dispose() }
                }
            } finally { $proc.Dispose() }
        }
        Clear-InlineStatus
        Remove-Item -LiteralPath $outLog, $errLog -Force -ErrorAction SilentlyContinue
    }
}

function Test-NodeUsable {
    $nodePath = Resolve-Executable "node"
    if ($null -eq $nodePath) { return $false }
    $versionText = (& $nodePath --version 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $versionText) { return $false }
    $majorText = $versionText.TrimStart("v").Split(".")[0]
    $major = 0
    if (-not [int]::TryParse($majorText, [ref]$major) -or $major -lt $MinimumNodeMajor) { return $false }
    $npmPath = Resolve-Executable "npm"
    if ($null -eq $npmPath) { return $false }
    & $npmPath --version *> $null
    return ($LASTEXITCODE -eq 0)
}

function Update-SessionPathFromRegistry {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$machinePath;$userPath"
}

function Test-Elevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Install-NodeViaWinget {
    if ($null -eq (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }
    Write-Host "==> Installing Node.js 22 LTS via winget (Windows may show an elevation prompt)"
    & winget install --id OpenJS.NodeJS.LTS --exact --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) { return $false }
    Update-SessionPathFromRegistry
    return $true
}

function Install-NodeViaUserZip {
    Write-Host "==> Installing a user-level Node.js 22 runtime under $env:LOCALAPPDATA (no elevation required)"
    $entry = $null
    try {
        Write-Host "==> Checking the latest Node.js $MinimumNodeMajor release"
        $indexCache = Join-Path $env:TEMP "originrouter-node-index.json"
        Read-WebFileWithProgress -Url "https://nodejs.org/dist/index.json" -OutPath $indexCache -Activity "Fetching the Node.js release list"
        $versions = Get-Content -LiteralPath $indexCache -Raw | ConvertFrom-Json
        $entry = $versions | Where-Object { $_.version -like "v$MinimumNodeMajor.*" } | Select-Object -First 1
    } catch {
        return $false
    }
    if ($null -eq $entry) { return $false }
    $version = $entry.version.TrimStart("v")
    $zipName = "node-$($entry.version)-win-x64.zip"
    $zipUrl = "https://nodejs.org/dist/v$version/$zipName"
    $installRoot = Join-Path $env:LOCALAPPDATA "OriginRouter"
    $binDir = Join-Path $installRoot "node-$($entry.version)-win-x64"
    try {
        if (-not (Test-Path -LiteralPath (Join-Path $binDir "node.exe"))) {
            $zipPath = Join-Path $env:TEMP $zipName
            Read-WebFileWithProgress -Url $zipUrl -OutPath $zipPath -Activity "Downloading Node.js v$version"
            Write-Host "==> Extracting Node.js v$version (this may take a minute)"
            Expand-ZipWithProgress -ZipPath $zipPath -DestinationPath $installRoot -Activity "Extracting Node.js v$version"
            Remove-Item $zipPath -Force
        }
    } catch {
        return $false
    }
    if (-not (Test-Path -LiteralPath (Join-Path $binDir "node.exe"))) { return $false }
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (($null -eq $userPath) -or (-not $userPath.Split(";").Contains($binDir))) {
        [Environment]::SetEnvironmentVariable("Path", "$userPath;$binDir", "User")
    }
    $env:Path = "$binDir;$env:Path"
    return $true
}

# Reuse a Node runtime installed by a previous run of this installer even if
# the current console has not picked up the updated user PATH yet.
$userNodeBins = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "OriginRouter") -Directory -Filter "node-*-win-x64" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^node-v(\d+)\.(\d+)\.(\d+)-win-x64$' } |
    Sort-Object -Property @{ Expression = { [version]($_.Name -replace '^node-v([0-9.]+)-win-x64$', '$1') } } -Descending
foreach ($userNodeBin in $userNodeBins) {
    if ((Test-Path -LiteralPath (Join-Path $userNodeBin.FullName 'node.exe')) -and
        (Test-Path -LiteralPath (Join-Path $userNodeBin.FullName 'npm.cmd'))) {
        $env:Path = "$($userNodeBin.FullName);$env:Path"
        if (Test-NodeUsable) { break }
    }
}

if (-not (Test-NodeUsable)) {
    Write-Host "==> Node.js $MinimumNodeMajor or later with npm was not found."
    $installed = $false
    if (Test-Elevated) {
        $installed = Install-NodeViaWinget
        if (-not $installed) { $installed = Install-NodeViaUserZip }
    } else {
        $installed = Install-NodeViaUserZip
        if (-not $installed) { $installed = Install-NodeViaWinget }
    }
    if (-not $installed -or -not (Test-NodeUsable)) {
        Stop-WithNodeGuidance "Automatic Node.js installation failed."
    }
}

$nodeCommand = Resolve-Executable "node"
$nodeVersionText = (& $nodeCommand --version).Trim()

$mutex = New-Object System.Threading.Mutex($false, "Local\OriginRouterInstaller")
if (-not $mutex.WaitOne(0)) {
    Write-Error "Another OriginRouter installation is running."
    exit 1
}

$managedRoot = if ($env:ORIGINROUTER_HOME) { $env:ORIGINROUTER_HOME } else { Join-Path $env:USERPROFILE ".originrouter" }
$managedBinDir = Join-Path $managedRoot "bin"
$managedVersionsDir = Join-Path $managedRoot "versions"
$installerPushedUserLocation = $false
try {
    $currentDir = (Get-Location).ProviderPath
    $systemRootPath = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
    if ($currentDir -and $currentDir.StartsWith($systemRootPath, [System.StringComparison]::OrdinalIgnoreCase) -and $env:USERPROFILE -and (Test-Path -LiteralPath $env:USERPROFILE)) {
        Push-Location -LiteralPath $env:USERPROFILE
        $installerPushedUserLocation = $true
    }
} catch { }

function Ensure-ManagedBinOnUserPath {
    param([string]$BinDir)
    $currentProcessPath = $env:Path
    $processEntries = @($currentProcessPath -split ';' | Where-Object { $_ -and $_.Trim() })
    if (-not ($processEntries | Where-Object { $_.Trim().Equals($BinDir, [System.StringComparison]::OrdinalIgnoreCase) })) {
        $env:Path = "$BinDir;$currentProcessPath"
    }
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $userEntries = @()
    if ($userPath) {
        $userEntries = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() })
    }
    if (-not ($userEntries | Where-Object { $_.Trim().Equals($BinDir, [System.StringComparison]::OrdinalIgnoreCase) })) {
        $nextUserPath = if ($userEntries.Count -gt 0) { "$BinDir;" + ($userEntries -join ';') } else { $BinDir }
        [Environment]::SetEnvironmentVariable("Path", $nextUserPath, "User")
    }
}

try {
    $existing = Get-Command originrouter -ErrorAction SilentlyContinue
    $existingPath = $null
    if ($null -ne $existing) { $existingPath = Resolve-Executable "originrouter" }
    $npmCommand = Resolve-Executable "npm"
    if ($null -eq $npmCommand) {
        throw "Could not find an npm executable (npm.exe, npm.cmd, or npm.bat)."
    }
    $npmGlobalRoot = (& $npmCommand root --global | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $npmGlobalRoot) {
        throw "Could not determine the global npm directory using $npmCommand."
    }
    $globalPackage = Join-Path $npmGlobalRoot "@originrouter\cli"
    if (Test-Path -LiteralPath $globalPackage) {
        $packageItem = Get-Item -LiteralPath $globalPackage -Force
        if ($null -ne $packageItem.LinkType) {
            throw "A repository-linked OriginRouter installation was found at $globalPackage. Run npm.cmd unlink --global @originrouter/cli before using the official installer."
        }
    }

    $packageSpec = "$PackageName@$Release"
    Write-Host "==> Node.js $nodeVersionText"

    $setupArgs = @()
    if ($Yes) { $setupArgs += "--yes" }
    if ($NoProxy) { $setupArgs += "--no-proxy" }
    if ($WithAgy) { $setupArgs += "--with-agy" }
    if ($DryRun) { $setupArgs += "--dry-run" }

    if ($DryRun) {
        Write-Host "Would stage $packageSpec under $managedVersionsDir and atomically link $managedBinDir\originrouter.cmd"
        $managedCmd = Join-Path $managedBinDir "originrouter.cmd"
        if (Test-Path -LiteralPath $managedCmd) {
            & $managedCmd setup @setupArgs
        } elseif ($null -ne $existingPath) {
            & $existingPath setup @setupArgs
        } else {
            Write-Host "Would run: originrouter setup --dry-run"
        }
        Write-PowerShellPolicyNoticeIfRestricted
        exit 0
    }

    New-Item -ItemType Directory -Path $managedVersionsDir -Force | Out-Null
    $safeRelease = ($Release -replace '[^0-9A-Za-z._-]', '_')
    $stagingDir = $null

    try {
        $installExit = 1
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            $stagingDir = Join-Path $managedVersionsDir (".staging-$safeRelease-$PID-$attempt-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
            New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
            if ($attempt -eq 1) {
                Write-Host "==> Staging $packageSpec into isolated managed slot (this may take a few minutes)"
            } else {
                Write-Host "==> Retrying $packageSpec installation (attempt $attempt of 2)"
            }
            $previousPrefixEnv = $env:npm_config_prefix
            $previousOmitEnv = $env:npm_config_omit
            $previousIncludeEnv = $env:npm_config_include
            $env:npm_config_prefix = $null
            $env:npm_config_omit = $null
            $env:npm_config_include = "optional"
            try {
                $installExit = Invoke-WithSpinner -FilePath $npmCommand -ArgumentList @("install", "--prefix", $stagingDir, "--no-audit", "--no-fund", "--no-save", "--include=optional", $packageSpec) -Activity "Installing $packageSpec"
            } finally {
                $env:npm_config_prefix = $previousPrefixEnv
                $env:npm_config_omit = $previousOmitEnv
                $env:npm_config_include = $previousIncludeEnv
            }
            if ($installExit -eq 0) { break }
            if ($null -ne $stagingDir -and (Test-Path -LiteralPath $stagingDir)) {
                Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
                $stagingDir = $null
            }
            if ($attempt -lt 2) { Start-Sleep -Seconds 3 }
        }
        if ($installExit -ne 0) {
            throw "OriginRouter CLI installation failed. Verify that $managedRoot is writable and that the npm registry is reachable."
        }

        $commitScript = Join-Path $stagingDir "node_modules\@originrouter\cli\src\update\commitManagedSlot.js"
        if (-not (Test-Path -LiteralPath $commitScript)) {
            throw "Staged OriginRouter package is missing commitManagedSlot.js."
        }
        $stagedPkgJsonPath = Join-Path $stagingDir "node_modules\@originrouter\cli\package.json"
        $stagedVersion = $null
        if (Test-Path -LiteralPath $stagedPkgJsonPath) {
            try {
                $stagedPkg = Get-Content -LiteralPath $stagedPkgJsonPath -Raw | ConvertFrom-Json
                if ($stagedPkg -and $stagedPkg.PSObject.Properties['version'] -and $stagedPkg.version) {
                    $stagedVersion = [string]$stagedPkg.version
                }
            } catch { }
        }
        if ($stagedVersion) {
            $existingTargetSlot = Join-Path $managedVersionsDir $stagedVersion
            if (Test-Path -LiteralPath $existingTargetSlot) {
                Write-Host "==> Stopping existing OriginRouter background service before refreshing $stagedVersion"
                Stop-PreviousOriginRouterService -PackageRoot (Join-Path $existingTargetSlot "node_modules\@originrouter\cli") -StateDir $managedRoot
            }
        }
        $activatedVersion = (& $nodeCommand $commitScript --managed-root $managedRoot --staging-dir $stagingDir --expected-version $Release).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw "Staged OriginRouter package failed pre-commit verification."
        }
        $stagingDir = $null
        Write-Host "==> Activated OriginRouter CLI $activatedVersion"
    } finally {
        if ($null -ne $stagingDir -and (Test-Path -LiteralPath $stagingDir)) {
            Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    Ensure-ManagedBinOnUserPath -BinDir $managedBinDir
    $cliPath = Join-Path $managedBinDir "originrouter.cmd"
    if (-not (Test-Path -LiteralPath $cliPath)) {
        throw "OriginRouter was installed, but $cliPath was not found."
    }

    & $cliPath --version
    if ($LASTEXITCODE -ne 0) { throw "The installed OriginRouter command failed verification." }
    Write-Host "==> Preparing the OriginRouter runtime"
    if ($Yes) {
        $setupExit = Invoke-WithSpinner -FilePath $cliPath -ArgumentList (@("setup") + $setupArgs) -Activity "Preparing the OriginRouter runtime" -TimeoutSeconds 1800
        if ($setupExit -ne 0) { throw "OriginRouter setup did not complete successfully. Run the same installer command again to resume." }
    } else {
        & $cliPath setup @setupArgs
        if ($LASTEXITCODE -ne 0) { throw "OriginRouter setup did not complete successfully. Run the same installer command again to resume." }
    }
    Write-Host "==> Verifying the installation"
    $verifyArgs = @('setup', '--verify')
    if ($WithAgy) { $verifyArgs += '--with-agy' }
    if ($NoProxy) { $verifyArgs += '--no-proxy' }
    & $cliPath @verifyArgs
    if ($LASTEXITCODE -ne 0) { throw "OriginRouter verification failed. Run the same installer command again to resume." }

    # Clean up any legacy global npm copy after setup has switched the daemon
    # onto the new managed slot so an old copy cannot shadow the managed CLI.
    if ((Test-Path -LiteralPath $globalPackage) -and -not $globalPackage.StartsWith($managedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "==> Removing legacy global npm copy at $globalPackage"
        $npmUninstallExit = 1
        try {
            $npmUninstallExit = Invoke-WithSpinner -FilePath $npmCommand -ArgumentList @("uninstall", "--global", $PackageName) -Activity "Removing legacy global npm copy" -TimeoutSeconds 120
        } catch {
            $npmUninstallExit = 1
        }
        if ($npmUninstallExit -eq 0) {
            Write-Host "==> Removed legacy global npm copy of $PackageName"
        } else {
            Write-Host "==> Note: an older OriginRouter command still exists at $globalPackage."
            Write-Host "    Your user PATH now prioritizes $managedBinDir; you can remove the old global npm copy with:"
            Write-Host "    npm.cmd uninstall --global @originrouter/cli"
        }
    }

    Write-Host "==> OriginRouter installation complete"
    Write-PowerShellPolicyNoticeIfRestricted
}
finally {
    if ($installerPushedUserLocation) {
        try { Pop-Location } catch { }
    }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
} catch [System.Management.Automation.PSSecurityException] {
    $policyErrorMessage = @'
{0} Installation was blocked by Windows PowerShell execution policy.
  Windows prevented a local `.ps1` script from running in this PowerShell session.

  Option 1 (recommended {1} bypass for this install only, no system setting changed):
    powershell -ExecutionPolicy Bypass -Command "irm https://originrouter.com/install.ps1 | iex"

  Option 2 (allow local scripts for your user account, then re-run the installer):
    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
    irm https://originrouter.com/install.ps1 | iex

  If your organization locks PowerShell policies via Group Policy, Option 1 or running inside Command Prompt (cmd.exe) still works.
'@
    Write-Host ($policyErrorMessage -f [char]0x2717, [char]0x2014)
    exit 1
} finally {
    # irm | iex executes inside the caller's PowerShell. Restore its state
    # after our children have finished rather than leaving stale OS settings.
    foreach ($proxyKey in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY')) {
        [Environment]::SetEnvironmentVariable($proxyKey, $installerPreviousProxyEnvironment[$proxyKey], 'Process')
    }
    [System.Net.WebRequest]::DefaultWebProxy = $installerPreviousWebProxy
}
