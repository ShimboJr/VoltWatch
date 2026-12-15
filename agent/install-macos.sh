#!/usr/bin/env bash
# VoltWatch Agent — macOS installer & LaunchAgent setup
# Usage:
#   ./install-macos.sh --api https://voltwatch-69ie.onrender.com/api/v1 --token YOUR_DEVICE_TOKEN
set -euo pipefail

API_URL=""
DEVICE_TOKEN=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --api)   API_URL="$2"; shift 2 ;;
    --token) DEVICE_TOKEN="$2"; shift 2 ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

if [[ -z "$API_URL" || -z "$DEVICE_TOKEN" ]]; then
  echo "Usage: $0 --api <API_URL> --token <DEVICE_TOKEN>"
  exit 1
fi

PYTHON_BIN="$(command -v python3)"
echo "==> Installing Python dependencies..."
"$PYTHON_BIN" -m pip install --user --upgrade psutil requests keyring || true

echo "==> Saving VoltWatch config..."
PYTHONPATH="$SCRIPT_DIR" "$PYTHON_BIN" -c "
from voltwatch_agent.config import Config, save_config
save_config(Config(api_url='$API_URL', device_token='$DEVICE_TOKEN'))
"

PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_FILE="$PLIST_DIR/com.voltwatch.agent.plist"
LOG_DIR="$HOME/Library/Application Support/VoltWatch/logs"
mkdir -p "$PLIST_DIR" "$LOG_DIR"

cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.voltwatch.agent</string>
  <key>WorkingDirectory</key>
  <string>$SCRIPT_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PYTHONPATH</key>
    <string>$SCRIPT_DIR</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>$PYTHON_BIN</string>
    <string>-m</string>
    <string>voltwatch_agent.main</string>
    <string>--no-tray</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/stderr.log</string>
</dict>
</plist>
EOF

echo "==> Loading LaunchAgent..."
launchctl unload "$PLIST_FILE" 2>/dev/null || true
launchctl load -w "$PLIST_FILE"

echo ""
echo "VoltWatch Agent is running on macOS! Logs: $LOG_DIR"

