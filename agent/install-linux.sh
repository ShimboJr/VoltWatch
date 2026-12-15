#!/usr/bin/env bash
# VoltWatch Agent — Linux installer & systemd user service setup
# Usage:
#   ./install-linux.sh --api https://voltwatch-69ie.onrender.com/api/v1 --token YOUR_DEVICE_TOKEN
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

echo "==> Installing Python dependencies..."
python3 -m pip install --user --upgrade psutil requests keyring || true

echo "==> Bootstrapping VoltWatch config & running diagnostics..."
PYTHONPATH="$SCRIPT_DIR" python3 -m voltwatch_agent.main --api "$API_URL" --token "$DEVICE_TOKEN" --doctor || true

SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/voltwatch-agent.service"
mkdir -p "$SERVICE_DIR"

PYTHON_BIN="$(command -v python3)"
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=VoltWatch Battery & Process Monitoring Agent
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$SCRIPT_DIR
Environment=PYTHONPATH=$SCRIPT_DIR
ExecStart=$PYTHON_BIN -m voltwatch_agent.main --no-tray
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF

echo "==> Enabling and starting systemd user service..."
systemctl --user daemon-reload
systemctl --user enable --now voltwatch-agent.service

echo ""
echo "VoltWatch Agent is running! Check status with:"
echo "  systemctl --user status voltwatch-agent.service"
echo "  journalctl --user -u voltwatch-agent.service -f"

