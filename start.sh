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

# Detect local IP for LAN option
LOCAL_IP=$(ipconfig | grep -A 4 "Wireless LAN adapter Wi-Fi" | grep "IPv4" | sed 's/.*: //' | tr -d '\r' || echo "127.0.0.1")
if [ -z "$LOCAL_IP" ] || [ "$LOCAL_IP" == "127.0.0.1" ]; then
  LOCAL_IP=$(ipconfig | grep -A 4 "Ethernet adapter" | grep "IPv4" | sed 's/.*: //' | tr -d '\r' || echo "127.0.0.1")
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

# Start the server
cargo run --release