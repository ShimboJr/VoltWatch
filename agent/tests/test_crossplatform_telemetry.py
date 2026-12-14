"""Unit tests for cross-platform battery parsers, telemetry, and watched process status."""

from voltwatch_agent.battery import parse_pmset_output, parse_linux_sysfs
from voltwatch_agent.mt5 import get_watched_status
from voltwatch_agent.telemetry import SystemTelemetry, get_system_telemetry
from voltwatch_agent.config import Config
from voltwatch_agent.client import build_payload


def test_parse_pmset_ac_charging():
    sample = (
        "Now drawing from 'AC Power'\n"
        " -InternalBattery-0 (id=12345)\t82%; charging; 0:45 remaining present: true\n"
    )
    st = parse_pmset_output(sample)
    assert st is not None
    assert st.percent == 82.0
    assert st.ac_connected is True
    assert st.charging is True
    assert st.secs_left is None


def test_parse_pmset_battery_discharging():
    sample = (
        "Now drawing from 'Battery Power'\n"
        " -InternalBattery-0 (id=12345)\t64%; discharging; 2:30 remaining present: true\n"
    )
    st = parse_pmset_output(sample)
    assert st is not None
    assert st.percent == 64.0
    assert st.ac_connected is False
    assert st.charging is False
    assert st.secs_left == 2 * 3600 + 30 * 60


def test_parse_linux_sysfs():
    st = parse_linux_sysfs("77\n", "Discharging\n", "0\n")
    assert st is not None
    assert st.percent == 77.0
    assert st.ac_connected is False
    assert st.charging is False

    st2 = parse_linux_sysfs("91\n", "Charging\n", "1\n")
    assert st2 is not None
    assert st2.ac_connected is True
    assert st2.charging is True


def test_get_watched_status_returns_per_process_list():
    status = get_watched_status(
        ["terminal64.exe", "ctrader.exe"],
        lister=lambda: ["explorer.exe", "TERMINAL64.EXE", "chrome.exe"],
    )
    assert status == [
        {"name": "terminal64.exe", "running": True},
        {"name": "ctrader.exe", "running": False},
    ]


def test_config_update_from_server_syncs_watched_processes():
    cfg = Config(api_url="https://example.com/api/v1", device_token="tok")
    changed = cfg.update_from_server({
        "intervalSec": 45,
        "configVersion": 2,
        "watchedProcesses": ["terminal64.exe", "ctrader.exe"],
    })
    assert changed is True
    assert cfg.mt5_process_names == ["terminal64.exe", "ctrader.exe"]


def test_build_payload_includes_optional_telemetry():
    p = build_payload(
        percent=80.0,
        charging=True,
        ac_connected=True,
        secs_left=None,
        mt5_running=True,
        uptime_sec=120,
        internet_latency_ms=42,
        agent_version="1.0.0",
        hostname="mac-rig",
        cpu_percent=18.4,
        ram_percent=52.1,
        disk_percent=63.0,
        watched_status=[{"name": "terminal64.exe", "running": True}],
    )
    assert p["cpuPercent"] == 18.4
    assert p["ramPercent"] == 52.1
    assert p["diskPercent"] == 63.0
    assert p["watchedStatus"] == [{"name": "terminal64.exe", "running": True}]


def test_get_system_telemetry_graceful_fallback():
    def _boom():
        raise RuntimeError("no psutil")
    t = get_system_telemetry(reader=_boom)
    assert t == SystemTelemetry(cpu_percent=None, ram_percent=None, disk_percent=None)

