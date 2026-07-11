$ErrorActionPreference = "Stop"

$port = if ($env:CODEX_RTL_PORT) { $env:CODEX_RTL_PORT } else { "9223" }
if (-not ($port -match '^\d+$') -or [int]$port -lt 1024 -or [int]$port -gt 65535) {
  Write-Error "CODEX_RTL_PORT must be an integer between 1024 and 65535."
}

$package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue

if (-not $package) {
  Write-Error "OpenAI Codex Windows package was not found."
}

$exe = Join-Path $package.InstallLocation "app\Codex.exe"

if (-not (Test-Path $exe)) {
  Write-Error "Could not find Codex.exe at $exe"
}

$running = Get-Process -Name Codex -ErrorAction SilentlyContinue
if ($running) {
  Write-Error "Codex is already running. Close it first, then run this launcher again so the debugging port is enabled."
}

Write-Host "Starting Codex with local DevTools port $port..."
$launchArgs = @("--remote-debugging-address=127.0.0.1", "--remote-debugging-port=$port")

try {
  Start-Process -FilePath $exe -ArgumentList $launchArgs -ErrorAction Stop
}
catch {
  Write-Warning "Direct launch of $exe failed: $($_.Exception.Message)"
  Write-Warning "Falling back to AppsFolder activation (required for locked-down MSIX/Store installs)."

  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) {
    Write-Warning "You are not running PowerShell as Administrator. Try re-running this script elevated first -- that alone fixes most 'Access is denied' errors for WindowsApps."
  }

  $aumid = "$($package.PackageFamilyName)!App"
  try {
    Start-Process "shell:AppsFolder\$aumid" -ArgumentList $launchArgs -ErrorAction Stop
    Write-Host "Launched via AppsFolder. NOTE: some MSIX-packaged apps ignore command-line arguments passed this way -- if the DevTools port doesn't come up, the Store build of Codex may not support --remote-debugging-port at all, and you may need a non-Store install of Codex Desktop instead."
  }
  catch {
    Write-Error "AppsFolder launch also failed: $($_.Exception.Message)`nTry: 1) re-run this script from an elevated (Administrator) PowerShell, or 2) install Codex Desktop from a non-Store source if available."
  }
}

Write-Host "Codex started. Keep it open, then run: npm run inject"
