"""
Configuration management.

Config is stored in %LOCALAPPDATA%\\VoltWatch\\config.json.
The device token is stored in Windows Credential Manager (via keyring) and
falls back to the JSON file with a user-only ACL warning if keyring fails.

A downloaded ``voltwatch-config.json`` placed next to the executable is
detected on first run and auto-imported.
"""

from __future__ import annotations

import json
import logging
import os
import stat
import sys
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

# ── Paths ──────────────────────────────────────────────────────────────────────

def get_data_dir() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
        data_dir = base / "VoltWatch"
    elif sys.platform == "darwin":
        data_dir = Path.home() / "Library" / "Application Support" / "VoltWatch"
    else:
        xdg = os.environ.get("XDG_CONFIG_HOME")
        base = Path(xdg) if xdg else (Path.home() / ".config")
        data_dir = base / "voltwatch"
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


def get_config_path() -> Path:
    return get_data_dir() / "config.json"


def _exe_dir() -> Path:
    """Directory of the running executable (or script)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).parent.parent


# ── Keyring helpers ────────────────────────────────────────────────────────────

_SERVICE = "VoltWatch"
_USERNAME = "device_token"


def _store_token_keyring(token: str) -> bool:
    try:
        import keyring  # type: ignore
        keyring.set_password(_SERVICE, _USERNAME, token)
        return True
    except Exception as exc:
        log.warning("keyring unavailable (%s); token will be stored in config.json", exc)
        return False


def _load_token_keyring() -> str | None:
    try:
        import keyring  # type: ignore
        return keyring.get_password(_SERVICE, _USERNAME)
    except Exception:
        return None


def _delete_token_keyring() -> None:
    try:
        import keyring  # type: ignore
        keyring.delete_password(_SERVICE, _USERNAME)
    except Exception:
        pass


# ── Config dataclass ───────────────────────────────────────────────────────────

class Config:
    """Holds all runtime configuration."""

    def __init__(
        self,
        api_url: str,
        device_token: str,
        interval_sec: int = 45,
        mt5_process_names: list[str] | None = None,
        log_level: str = "INFO",
        dashboard_url: str = "",
        config_version: int = 1,
    ) -> None:
        self.api_url = api_url.rstrip("/")
        self.device_token = device_token
        self.interval_sec = max(30, min(60, interval_sec))
        self.mt5_process_names = mt5_process_names or ["terminal64.exe", "terminal.exe"]
        self.log_level = log_level
        self.dashboard_url = dashboard_url
        self.config_version = config_version

    def update_from_server(self, server_config: dict[str, Any]) -> bool:
        """Apply server-returned config (intervalSec, watchedProcesses). Returns True if changed."""
        new_interval = server_config.get("intervalSec", self.interval_sec)
        new_interval = max(30, min(60, int(new_interval)))
        new_version  = server_config.get("configVersion", self.config_version)
        changed = new_interval != self.interval_sec
        self.interval_sec   = new_interval
        self.config_version = new_version

        watched = server_config.get("watchedProcesses")
        if isinstance(watched, list):
            cleaned = [str(n).strip() for n in watched if str(n).strip()]
            if cleaned and cleaned != self.mt5_process_names:
                self.mt5_process_names = cleaned
                changed = True

        return changed

    def to_dict(self) -> dict:
        return {
            "apiUrl": self.api_url,
            # Token stored in keyring; include here only as fallback marker
            "intervalSec": self.interval_sec,
            "mt5ProcessNames": self.mt5_process_names,
            "logLevel": self.log_level,
            "dashboardUrl": self.dashboard_url,
            "configVersion": self.config_version,
        }


# ── Persistence ────────────────────────────────────────────────────────────────

def save_config(cfg: Config, store_token_in_file: bool = False) -> None:
    """Persist config to disk. Token goes to keyring unless fallback is forced."""
    path = get_config_path()
    data = cfg.to_dict()

    # Try keyring first
    if not _store_token_keyring(cfg.device_token) or store_token_in_file:
        data["deviceToken"] = cfg.device_token
        log.warning("Storing token in config.json — ensure file permissions are restricted")

    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)

    # Restrict permissions (icacls on Windows, 0600 on Linux/macOS)
    try:
        if sys.platform == "win32":
            import subprocess  # noqa: S404
            subprocess.run(  # noqa: S603
                ["icacls", str(path), "/inheritance:r", "/grant:r", f"{os.getlogin()}:(R,W)"],
                capture_output=True,
                check=False,
            )
        else:
            os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    except Exception:
        pass

    log.info("Config saved to %s", path)


def load_config() -> Config | None:
    """
    Load config from disk.
    1. Check for a downloaded voltwatch-config.json next to the exe.
    2. Load from the standard data directory.
    3. Merge token from keyring.
    """
    # Check for bootstrap config next to exe
    bootstrap = _exe_dir() / "voltwatch-config.json"
    if bootstrap.exists():
        try:
            with open(bootstrap, encoding="utf-8") as f:
                data = json.load(f)
            log.info("Importing bootstrap config from %s", bootstrap)
            cfg = _dict_to_config(data)
            if cfg:
                save_config(cfg)
                bootstrap.rename(bootstrap.with_suffix(".json.imported"))
                return cfg
        except Exception as exc:
            log.warning("Failed to import bootstrap config: %s", exc)

    path = get_config_path()
    if not path.exists():
        return None

    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except Exception as exc:
        log.error("Cannot read config: %s", exc)
        return None

    return _dict_to_config(data)


def _dict_to_config(data: dict) -> Config | None:
    api_url = data.get("apiUrl") or data.get("api_url", "")
    if not api_url:
        log.error("Config missing apiUrl")
        return None

    # Token from keyring first, then JSON
    token = _load_token_keyring() or data.get("deviceToken") or data.get("device_token", "")
    if not token:
        log.error("Config missing device token")
        return None

    return Config(
        api_url=api_url,
        device_token=token,
        interval_sec=int(data.get("intervalSec", 45)),
        mt5_process_names=data.get("mt5ProcessNames") or ["terminal64.exe", "terminal.exe"],
        log_level=data.get("logLevel", "INFO"),
        dashboard_url=data.get("dashboardUrl", ""),
        config_version=int(data.get("configVersion", 1)),
    )


# ── Cross-platform autostart (Windows HKCU, macOS LaunchAgent, Linux desktop) ──

_RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
_RUN_VALUE = "VoltWatchAgent"


def _macos_plist_path() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / "com.voltwatch.agent.plist"


def _linux_autostart_path() -> Path:
    return Path.home() / ".config" / "autostart" / "voltwatch-agent.desktop"


def set_autostart(enabled: bool) -> bool:
    """Toggle auto-start at login on Windows, macOS, or Linux."""
    if sys.platform == "win32":
        try:
            import winreg  # type: ignore
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, _RUN_KEY, 0, winreg.KEY_SET_VALUE)
            if enabled:
                exe = sys.executable
                winreg.SetValueEx(key, _RUN_VALUE, 0, winreg.REG_SZ, f'"{exe}"')
                log.info("Autostart enabled (Windows HKCU)")
            else:
                try:
                    winreg.DeleteValue(key, _RUN_VALUE)
                    log.info("Autostart disabled (Windows HKCU)")
                except FileNotFoundError:
                    pass
            winreg.CloseKey(key)
            return True
        except Exception as exc:
            log.error("Failed to set Windows autostart: %s", exc)
            return False

    if sys.platform == "darwin":
        try:
            plist = _macos_plist_path()
            if enabled:
                plist.parent.mkdir(parents=True, exist_ok=True)
                args_xml = (
                    f"<string>{sys.executable}</string>"
                    if getattr(sys, "frozen", False)
                    else f"<string>{sys.executable}</string><string>-m</string><string>voltwatch_agent.main</string><string>--no-tray</string>"
                )
                plist.write_text(
                    '<?xml version="1.0" encoding="UTF-8"?>\n'
                    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
                    '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
                    '<plist version="1.0"><dict>\n'
                    '  <key>Label</key><string>com.voltwatch.agent</string>\n'
                    f'  <key>ProgramArguments</key><array>{args_xml}</array>\n'
                    '  <key>RunAtLoad</key><true/>\n'
                    '  <key>KeepAlive</key><true/>\n'
                    '</dict></plist>\n',
                    encoding="utf-8",
                )
                log.info("Autostart enabled (macOS LaunchAgent: %s)", plist)
            else:
                plist.unlink(missing_ok=True)
                log.info("Autostart disabled (macOS LaunchAgent)")
            return True
        except Exception as exc:
            log.error("Failed to set macOS autostart: %s", exc)
            return False

    # Linux XDG autostart (.desktop)
    try:
        desktop = _linux_autostart_path()
        if enabled:
            desktop.parent.mkdir(parents=True, exist_ok=True)
            exec_cmd = (
                f'"{sys.executable}"'
                if getattr(sys, "frozen", False)
                else f'"{sys.executable}" -m voltwatch_agent.main --no-tray'
            )
            desktop.write_text(
                "[Desktop Entry]\n"
                "Type=Application\n"
                "Name=VoltWatch Agent\n"
                f"Exec={exec_cmd}\n"
                "X-GNOME-Autostart-enabled=true\n",
                encoding="utf-8",
            )
            log.info("Autostart enabled (Linux desktop: %s)", desktop)
        else:
            desktop.unlink(missing_ok=True)
            log.info("Autostart disabled (Linux desktop)")
        return True
    except Exception as exc:
        log.error("Failed to set Linux autostart: %s", exc)
        return False


def get_autostart() -> bool:
    """Return True if login autostart is currently configured."""
    if sys.platform == "win32":
        try:
            import winreg  # type: ignore
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, _RUN_KEY, 0, winreg.KEY_READ)
            try:
                winreg.QueryValueEx(key, _RUN_VALUE)
                return True
            except FileNotFoundError:
                return False
            finally:
                winreg.CloseKey(key)
        except Exception:
            return False
    if sys.platform == "darwin":
        return _macos_plist_path().exists()
    return _linux_autostart_path().exists()
