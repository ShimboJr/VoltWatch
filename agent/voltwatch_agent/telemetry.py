"""
System health telemetry (CPU %, RAM %, Disk %).

Pure dataclass + injectable reader so unit tests run cleanly on any OS.
"""

from __future__ import annotations

import logging
import os
import sys
from dataclasses import dataclass
from typing import Callable

log = logging.getLogger(__name__)


@dataclass
class SystemTelemetry:
    cpu_percent: float | None = None
    ram_percent: float | None = None
    disk_percent: float | None = None


def _clamp_pct(val: float | int | None) -> float | None:
    if val is None:
        return None
    try:
        return round(max(0.0, min(100.0, float(val))), 1)
    except (TypeError, ValueError):
        return None


def _read_via_psutil() -> SystemTelemetry:
    try:
        import psutil  # type: ignore

        cpu = psutil.cpu_percent(interval=None)
        ram = psutil.virtual_memory().percent
        root_path = os.environ.get("SystemDrive", "C:") + "\\" if sys.platform == "win32" else "/"
        disk = psutil.disk_usage(root_path).percent
        return SystemTelemetry(
            cpu_percent=_clamp_pct(cpu),
            ram_percent=_clamp_pct(ram),
            disk_percent=_clamp_pct(disk),
        )
    except Exception as exc:
        log.debug("System telemetry read failed: %s", exc)
        return SystemTelemetry()


def get_system_telemetry(
    reader: Callable[[], SystemTelemetry] = _read_via_psutil,
) -> SystemTelemetry:
    """Return current CPU, RAM, and Disk usage percentages (graceful None fallback)."""
    try:
        return reader()
    except Exception as exc:
        log.debug("Telemetry reader error: %s", exc)
        return SystemTelemetry()

