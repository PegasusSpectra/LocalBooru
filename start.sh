#!/bin/bash
# Booru server start script
# Asks about LAN hosting, then starts the web server

set -e

cd "$(dirname "$0")"

# Check if server is already running on port 8080
if lsof -Pi :8080 -sTCP:LISTEN -t >/dev/null 2>&1 || netstat -tuln 2>/dev/null | grep -q ":8080 "; then
  echo "=== Booru Server ==="
  echo ""
  echo "ERROR: Server is already running on port 8080!"
  echo ""
  echo "To stop the existing server, run: pkill -f 'cargo run' or find the process manually"
  echo ""
  exit 1
fi

# Detect local IP for LAN option — prefer the interface with the default route
LOCAL_IP=$(powershell -NoProfile -Command "(Get-NetIPConfiguration | Where-Object {\$_.IPv4DefaultGateway -ne \$null -and \$_.IPv4Address.IPAddress -notlike '169.254.*'} | Select-Object -First 1).IPv4Address.IPAddress" 2>/dev/null | tr -d '\r' || echo "")
if [ -z "$LOCAL_IP" ]; then
  # Fallback: first non-link-local IPv4 from ipconfig
  LOCAL_IP=$(ipconfig | grep "IPv4" | sed 's/.*: //' | tr -d ' \r' | grep -v "^169\.254\." | head -1 || echo "127.0.0.1")
fi
if [ -z "$LOCAL_IP" ]; then
  LOCAL_IP="127.0.0.1"
fi

echo "=== Booru Server ==="
echo ""
echo "Local IP detected: $LOCAL_IP"
echo ""
echo "Host on LAN? (y/n)"
echo "  y = accessible from other devices on your network (http://$LOCAL_IP:8080)"
echo "  n = localhost only (http://localhost:8080)"
read -p "Choice: " -n 1 -r
echo ""

if [[ $REPLY =~ ^[Yy]$ ]]; then
  export BOORU_HOST="0.0.0.0"
  export BOORU_PORT="8080"
  echo "Starting server on http://0.0.0.0:8080 (LAN accessible)"
else
  export BOORU_HOST="127.0.0.1"
  export BOORU_PORT="8080"
  echo "Starting server on http://127.0.0.1:8080 (localhost only)"
fi

echo ""
echo "Press Ctrl+C to stop the server"
echo ""

# Start the e621 auto-tagger daemon in the background.
# The script guards itself with a pidfile, so double-starts exit immediately.
PY=""
if command -v python3 >/dev/null 2>&1; then PY=python3; elif command -v python >/dev/null 2>&1; then PY=python; fi
if [ -n "$PY" ]; then
  nohup "$PY" -I scripts/e621_tagger.py data/booru.db --watch --interval 30 >> tagger.log 2>&1 &
  echo "e621 auto-tagger daemon started (output: tagger.log)"
fi

# Start the server
cargo run --release