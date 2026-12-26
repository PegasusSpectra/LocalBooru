# Booru installer - Windows (x64 and ARM64)
#
# Installs the Rust toolchain via rustup if missing, finds a working linker
# (MSVC, or WinLibs mingw64 + the GNU toolchain when MSVC isn't installed),
# builds the server binary, and creates the runtime directories.
#
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#         (or just double-click install.bat)
# Options: -SkipBuild   set up everything but don't compile
#
# NOTE: keep this file pure ASCII - Windows PowerShell 5.1 reads BOM-less
# .ps1 files with the system ANSI codepage, and non-ASCII characters break it.

param([switch]$SkipBuild)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$Arch = $env:PROCESSOR_ARCHITECTURE   # AMD64 | ARM64 | x86
Write-Host "=== Booru Installer ==="
Write-Host "Platform: Windows $Arch"
Write-Host ""

function Find-WinLibsBin {
    # WinLibs installed via winget lands under one of these package roots
    $roots = @(
        "$env:LOCALAPPDATA\Microsoft\WinGet\Packages",
        "$PSScriptRoot\appdata\Local\Microsoft\WinGet\Packages"
    )
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        $hits = Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName "mingw64\bin" } |
            Where-Object { Test-Path $_ }
        if ($hits) { return $hits | Select-Object -First 1 }
    }
    return $null
}

# [1/4] Rust toolchain
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Write-Host "[1/4] Rust not found - installing via rustup (stable, minimal profile)..."
    $init = Join-Path $env:TEMP "rustup-init.exe"
    Invoke-WebRequest -Uri "https://rustup.rs/rustup-init.exe" -OutFile $init -UseBasicParsing
    & $init -y --default-toolchain stable --profile minimal
    # Refresh PATH so cargo/rustup are usable for the rest of this session
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
                [Environment]::GetEnvironmentVariable("Path", "User")
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
        Write-Host "ERROR: rustup finished but cargo is not on PATH. Open a new terminal and re-run." -ForegroundColor Red
        exit 1
    }
} else {
    Write-Host "[1/4] Rust toolchain found: $(cargo --version)"
}

# [2/4] Runtime directories (created before building so a build failure still
# leaves a usable folder structure)
Write-Host "[2/4] Creating runtime directories..."
New-Item -ItemType Directory -Force -Path uploads, models, data, static | Out-Null

if ($SkipBuild) {
    Write-Host "      -SkipBuild given - skipping compilation"
    Write-Host ""
    Write-Host "=== Setup complete (no build) ==="
    Write-Host "Build later with:  cargo build --release --bin booru   (or re-run install.ps1)"
    exit 0
}

# [3/4] Linker choice + build
Write-Host "[3/4] Checking linker..."
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$msvc = $false
if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if ($LASTEXITCODE -eq 0 -and $vsPath) { $msvc = $true }
}

Write-Host "[4/4] Building release binary (target\release\booru.exe)..."
if ($msvc) {
    Write-Host "      MSVC toolchain found - building with the default toolchain"
    cargo build --release --bin booru
} elseif ($Arch -eq "AMD64") {
    # No MSVC: use the GNU toolchain with WinLibs mingw64. (rustup's own
    # self-contained binutils are incomplete on some systems - dlltool fails -
    # so a real mingw64 goes on PATH for the build.)
    $bin = Find-WinLibsBin
    if (-not $bin) {
        Write-Host "      WinLibs not found - installing via winget..."
        winget install -e --id BrechtSanders.WinLibs.POSIX.UCRT --accept-source-agreements --accept-package-agreements
        $bin = Find-WinLibsBin
    }
    if (-not $bin) {
        Write-Host "ERROR: no linker available. Install one of:" -ForegroundColor Red
        Write-Host "  - Visual Studio Build Tools with the 'Desktop development with C++' workload"
        Write-Host "  - WinLibs:  winget install BrechtSanders.WinLibs.POSIX.UCRT"
        exit 1
    }
    Write-Host "      Using WinLibs mingw64: $bin"
    $env:Path = "$bin;$env:Path"
    rustup toolchain install stable-x86_64-pc-windows-gnu
    cargo +stable-x86_64-pc-windows-gnu build --release --bin booru
} else {
    Write-Host "ERROR: Windows on $Arch needs the MSVC linker (no GNU toolchain exists for it)." -ForegroundColor Red
    Write-Host "Install Visual Studio 2022 Build Tools with the C++ workload, then re-run:"
    Write-Host "  winget install Microsoft.VisualStudio.2022.BuildTools --override --add Microsoft.VisualStudio.Workload.VCTools --passive"
    exit 1
}

# Optional auto-tagger check (scripts/ are stdlib-only - no pip packages)
$py = Get-Command python -ErrorAction SilentlyContinue
if ($py) {
    Write-Host "      python found - start.bat will launch the e621 auto-tagger daemon"
} else {
    Write-Host "      python not found - the server works without it; the auto-tagger needs Python 3"
}

Write-Host ""
Write-Host "=== Install complete ==="
Write-Host "Start the server:  start.bat    (or .\target\release\booru.exe)"
Write-Host "Open:              http://localhost:8080"