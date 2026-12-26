#!/usr/bin/env bash
# Booru installer — Linux & macOS, any architecture (x86_64, ARM64/aarch64,
# armv7l, ...). The server is built natively for whatever machine runs this,
# so the same script works on an x64 desktop and an ARM64 single-board computer.
#
# Usage:  ./install.sh
set -euo pipefail
cd "$(dirname "$0")"

OS="$(uname -s)"
ARCH="$(uname -m)"
echo "=== Booru Installer ==="
echo "Platform: $OS $ARCH"
echo ""

# [1/4] Rust toolchain — arch-agnostic; rustup picks the right host triple.
if ! command -v cargo >/dev/null 2>&1; then
  echo "[1/4] Rust not found — installing via rustup (stable, minimal profile)..."
  if command -v curl >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal
  else
    echo "ERROR: need curl or wget to install Rust. Install it manually: https://rustup.rs" >&2
    exit 1
  fi
  # Make cargo available for the rest of this script
  if [ -f "$HOME/.cargo/env" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.cargo/env"
  fi
else
  echo "[1/4] Rust toolchain found: $(cargo --version)"
fi

# [2/4] Build the server — server bin only (skips the GUI's heavier deps).
# No --target flag: builds for the native architecture (x64 or ARM64 alike)
# into target/release/booru.
echo "[2/4] Building release binary (this takes a few minutes on first run)..."
cargo build --release --bin booru

# [3/4] Runtime directories
echo "[3/4] Creating runtime directories..."
mkdir -p uploads models data static

# [4/4] Python — optional, only for the e621 auto-tagger daemon.
# All scripts in scripts/ are stdlib-only (no pip packages needed).
echo "[4/4] Checking Python for the optional auto-tagger..."
if command -v python3 >/dev/null 2>&1; then
  echo "      python3 found ($(python3 --version 2>&1)) — start.sh launches the auto-tagger"
else
  echo "      python3 not found — the server works without it; the auto-tagger daemon needs Python 3"
fi

chmod +x start.sh 2>/dev/null || true

echo ""
echo "=== Install complete ($ARCH build) ==="
echo "Start the server:  ./start.sh"
echo "Or directly:       ./target/release/booru    (then open http://localhost:8080)"