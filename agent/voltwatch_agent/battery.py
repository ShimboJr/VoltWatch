"""
Battery state reading.

Primary: psutil.sensors_battery()
Fallback: PowerShell Win32_Battery CIM query (Windows-only)

Pure-function interface so tests run on any platform without psutil or Windows.
"""

from __future__ import annotations

import logging
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

log = logging.getLogger(__name__)


# ── Data class ─────────────────────────────────────────────────────────────────

@dataclass
class BatteryState:
    percent: float          # 0.0 – 100.0
    ac_connected: bool      # Charger physically plugged in
    charging: bool          # Battery actually gaining charge
    secs_left: int | None   # Estimated seconds remaining (None = unknown/unlimited)

    @property
    def percent_rounded(self) -> int:
        return round(self.percent)


# ── Pure helpers ───────────────────────────────────────────────────────────────

def parse_psutil_battery(
    percent: float,
    secs_left: float | None,
    power_plugged: bool,
) -> BatteryState:
    """
    Convert raw psutil values into a BatteryState.

    psutil sets secs_left to a very large number or -1 when plugged in and
    full; we normalise those to None.

    Args:
        percent:      Battery percentage (0–100).
        secs_left:    psutil secsleft value (may be None / -1 / very large).
        power_plugged: psutil power_plugged value.
    """
    # Laptop may be plugged in but NOT charging (charge cap / full battery)
    charging = power_plugged and percent < 99.5

    normalised_secs: int | None = None
    if not power_plugged and secs_left is not None and 0 < secs_left < 86_400 * 7:
        normalised_secs = int(secs_left)

    return BatteryState(
        percent=round(percent, 1),
        ac_connected=power_plugged,
        charging=charging,
        secs_left=normalised_secs,
    )


def parse_powershell_output(stdout: str) -> BatteryState | None:
    """
    Parse the newline-separated output of the PowerShell fallback query.

    Expected format (two lines):
        EstimatedChargeRemaining: 75
        BatteryStatus: 2

    BatteryStatus values:
        1 = Discharging, 2 = AC, 3 = Fully Charged,
        4 = Low, 5 = Critical, 6 = Charging, 7 = Charging High,
        8 = Charging Low, 9 = Charging Critical, 10 = Undefined, 11 = Partially Charged
    """
    data: dict[str, str] = {}
    for line in stdout.strip().splitlines():
        if ":" in line:
            k, _, v = line.partition(":")
            data[k.strip()] = v.strip()

    try:
        percent = float(data["EstimatedChargeRemaining"])
        status = int(data["BatteryStatus"])
    except (KeyError, ValueError):
        return None

    ac_connected = status in (2, 3, 6, 7, 8, 9, 11)
    charging = status in (6, 7, 8, 9)
    secs_left: int | None = None

    if not ac_connected:
        try:
            secs_left = int(float(data.get("EstimatedRunTime", "-1"))) * 60
            if secs_left <= 0 or secs_left > 86_400 * 7:
                secs_left = None
        except (ValueError, TypeError):
            secs_left = None

    return BatteryState(
        percent=round(percent, 1),
        ac_connected=ac_connected,
        charging=charging,
        secs_left=secs_left,
    )


def parse_pmset_output(stdout: str) -> BatteryState | None:
    """
    Parse macOS ``pmset -g batt`` output.

    Example:
        Now drawing from 'AC Power'
         -InternalBattery-0 (id=...)    82%; charging; 0:45 remaining present: true
    """
    ac_connected = "AC Power" in stdout
    pct_match = re.search(r"(\d+(?:\.\d+)?)%", stdout)
    if not pct_match:
        return None
    percent = float(pct_match.group(1))
    lower = stdout.lower()
    charging = ac_connected and ("charging;" in lower) and ("not charging" not in lower) and ("discharging" not in lower)

    secs_left: int | None = None
    if not ac_connected:
        time_match = re.search(r"(\d+):(\d+)\s+remaining", lower)
        if time_match:
            hrs, mins = int(time_match.group(1)), int(time_match.group(2))
            secs = hrs * 3600 + mins * 60
            if 0 < secs < 86_400 * 7:
                secs_left = secs

    return BatteryState(
        percent=round(percent, 1),
        ac_connected=ac_connected,
        charging=charging,
        secs_left=secs_left,
    )


def parse_linux_sysfs(capacity_str: str, status_str: str, ac_online_str: str | None = None) -> BatteryState | None:
    """
    Parse Linux ``/sys/class/power_supply/BAT*/`` values.
    """
    try:
        percent = float(capacity_str.strip())
    except (ValueError, TypeError):
        return None

    status = status_str.strip().lower()
    if ac_online_str is not None and ac_online_str.strip() in ("0", "1"):
        ac_connected = ac_online_str.strip() == "1"
    else:
        ac_connected = status in ("charging", "full", "not charging")

    charging = status == "charging"
    return BatteryState(
        percent=round(max(0.0, min(100.0, percent)), 1),
        ac_connected=ac_connected,
        charging=charging,
        secs_left=None,
    )


# ── Platform readers ───────────────────────────────────────────────────────────

def _read_via_psutil() -> BatteryState | None:
    try:
        import psutil  # type: ignore
        batt = psutil.sensors_battery()
        if batt is None:
            return None
        return parse_psutil_battery(batt.percent, batt.secsleft, batt.power_plugged)
    except Exception as exc:
        log.debug("psutil battery read failed: %s", exc)
        return None


_PS_QUERY = (
    "Get-CimInstance Win32_Battery | "
    "Select-Object EstimatedChargeRemaining, BatteryStatus, EstimatedRunTime | "
    "ForEach-Object { "
    "  \"EstimatedChargeRemaining: $($_.EstimatedChargeRemaining)\"; "
    "  \"BatteryStatus: $($_.BatteryStatus)\"; "
    "  \"EstimatedRunTime: $($_.EstimatedRunTime)\" "
    "}"
)


def _read_via_powershell() -> BatteryState | None:
    try:
        result = subprocess.run(  # noqa: S603, S607
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", _PS_QUERY],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if result.returncode != 0:
            log.debug("PowerShell battery query failed: %s", result.stderr)
            return None
        return parse_powershell_output(result.stdout)
    except Exception as exc:
        log.debug("PowerShell battery fallback failed: %s", exc)
        return None


def _read_via_pmset() -> BatteryState | None:
    try:
        result = subprocess.run(  # noqa: S603, S607
            ["pmset", "-g", "batt"],
            capture_output=True,
            text=True,
            timeout=8,
        )
        if result.returncode != 0:
            return None
        return parse_pmset_output(result.stdout)
    except Exception as exc:
        log.debug("pmset battery fallback failed: %s", exc)
        return None


def _read_via_linux_sysfs() -> BatteryState | None:
    try:
        base = Path("/sys/class/power_supply")
        if not base.exists():
            return None
        bat_dir = next((p for p in sorted(base.iterdir()) if p.name.startswith("BAT")), None)
        if not bat_dir:
            return None
        cap = (bat_dir / "capacity").read_text(encoding="utf-8")
        status = (bat_dir / "status").read_text(encoding="utf-8")
        ac_online: str | None = None
        for ac_name in ("AC", "AC0", "ACAD", "ADP0", "ADP1"):
            ac_path = base / ac_name / "online"
            if ac_path.exists():
                ac_online = ac_path.read_text(encoding="utf-8")
                break
        return parse_linux_sysfs(cap, status, ac_online)
    except Exception as exc:
        log.debug("Linux sysfs battery fallback failed: %s", exc)
        return None


# ── Public API ─────────────────────────────────────────────────────────────────

def get_battery_state(
    psutil_reader: Callable[[], BatteryState | None] = _read_via_psutil,
    ps_reader: Callable[[], BatteryState | None] = _read_via_powershell,
    pmset_reader: Callable[[], BatteryState | None] = _read_via_pmset,
    linux_reader: Callable[[], BatteryState | None] = _read_via_linux_sysfs,
) -> BatteryState | None:
    """
    Read current battery state.

    Tries psutil first, then falls back to the native platform reader:
      - Windows: PowerShell Win32_Battery
      - macOS:   pmset -g batt
      - Linux:   /sys/class/power_supply/BAT*
    """
    state = psutil_reader()
    if state is not None:
        return state

    if sys.platform == "win32":
        state = ps_reader()
    elif sys.platform == "darwin":
        state = pmset_reader()
    elif sys.platform.startswith("linux"):
        state = linux_reader()

    return state


def states_differ(prev: BatteryState | None, curr: BatteryState | None) -> bool:
    """Return True if the AC/charging state changed (triggers an immediate event send)."""
    if prev is None or curr is None:
        return False
    return prev.ac_connected != curr.ac_connected or prev.charging != curr.charging
