/**
 * live.js — Live screen controller (the primary monitoring screen).
 *
 * Manages:
 *  - Multi-device live overview strip (when user owns 2+ devices)
 *  - Planned maintenance banner + one-tap maintenance modal
 *  - Hero ring gauge, status banner, chips row
 *  - Runway & Charging ETA card (wired to trendSecsLeft, secsToFull, drainRatePctPerHour)
 *  - System health telemetry card (CPU %, RAM %, Disk %, Network latency, Watched apps)
 *  - 60-minute sparkline (throttled — only refetches when deviceId or lastSeenAt changes)
 *  - Offline diagnosis card (case-insensitive status + likelyCause)
 *  - Active alerts strip & critical alert takeover
 *  - Interactive Pre-Travel Readiness Check (Away Mode)
 *  - Quick actions, pull-to-refresh, time-ago ticker (leak-free lifecycle)
 */

import { store }    from '../store.js';
import { api, alerts as alertsApi, devices as devicesApi } from '../api.js';
import { router }   from '../router.js';
import { notify }   from '../notify.js';
import { sound }    from '../sound.js';
import { getCurrentSubscription, listSubscriptions, subscribe as subscribePush, sendTestPush, isPushSupported } from '../push.js';
import { RingGauge }  from '../components/ring-gauge.js';
import { Sparkline }  from '../components/sparkline.js';
import {
  timeAgo, startTimeTicker, formatDuration, shutdownTime,
  powerState, statusBanner, formatDrainInfo, gaugeColour,
} from '../format.js';

let _initDone      = false;
let _gauge         = null;
let _sparkline     = null;
let _tickerCleanup = null;
let _wakeLock      = null;
let _glanceActive  = false;
let _takeoverActive = false;
let _titleInterval = null;
let _renderTime    = Date.now();

// Sparkline throttle state — avoids refetching /readings?range=1h on every 5s poll
let _sparklineDeviceId = null;
let _sparklineLastSeen = null;
let _sparklineFetchedAt = 0;
const SPARKLINE_MIN_INTERVAL_MS = 25_000;

// ─── Init / Destroy ───────────────────────────────────────────

export function initLivePage() {
  if (!_initDone) {
    _initDone = true;
    _buildGauge();
    _buildSparkline();
    _wireQuickActions();
    _wirePullToRefresh();
    _wireArmSound();
    _wireGlanceMode();
    _wireCriticalTakeover();

    // Subscribe once — never stack duplicate listeners across tab switches
    store.subscribe('status', _render);
    store.subscribe('alerts', _renderAlerts);
    store.subscribe('devices', _renderMultiDeviceStrip);
    store.subscribe('deviceId', () => _renderMultiDeviceStrip(store.get('devices')));
  } else {
    // Re-sync current state on re-entry
    const cur = store.get('status');
    if (cur) _render(cur);
    _renderMultiDeviceStrip(store.get('devices'));
  }

  if (!_tickerCleanup) {
    _tickerCleanup = startTimeTicker(_tickTimeAgo);
  }
}

export function destroyLivePage() {
  if (_tickerCleanup) {
    _tickerCleanup();
    _tickerCleanup = null;
  }
  _releaseWakeLock();
}

// ─── Gauge & Sparkline setup ──────────────────────────────────

function _buildGauge() {
  const wrap = document.getElementById('gauge-wrap');
  if (!wrap) return;
  _gauge = new RingGauge(wrap);
  _gauge.skeleton();
}

function _buildSparkline() {
  const wrap = document.getElementById('sparkline-wrap');
  if (!wrap) return;
  _sparkline = new Sparkline(wrap);
}

// ─── Multi-device quick overview strip ────────────────────────

function _renderMultiDeviceStrip(list) {
  const strip = document.getElementById('multi-device-strip');
  if (!strip) return;

  const devices = list || [];
  if (devices.length < 2) {
    strip.style.display = 'none';
    return;
  }

  const activeId = String(store.get('deviceId') || '');
  const settings = store.get('settings') || {};
  const staleSec = settings.staleAfterSec ?? 120;
  const offSec   = settings.offlineThresholdSec ?? 180;
  const offset   = store.get('clockOffsetMs') || 0;

  strip.style.display = 'flex';
  strip.innerHTML = devices.map(d => {
    const id = String(d._id);
    const isActive = id === activeId;
    const r = d.latestReading || {};
    const pct = r.percent != null ? `${Math.round(r.percent)}%` : '—';
    const icon = r.acConnected == null ? '📡' : (r.charging ? '⚡' : r.acConnected ? '🔌' : '🔋');

    let dotClass = 'dot-offline';
    if (d.plannedStopUntil && new Date(d.plannedStopUntil).getTime() > Date.now() + offset) {
      dotClass = 'dot-maint';
    } else if (d.lastSeenAt) {
      const ageSec = Math.max(0, (Date.now() + offset - new Date(d.lastSeenAt).getTime()) / 1000);
      if (ageSec <= staleSec) dotClass = 'dot-online';
      else if (ageSec <= offSec) dotClass = 'dot-stale';
    }

    return `
      <button class="multi-dev-pill ${isActive ? 'active' : ''}" data-switch-device="${id}" aria-pressed="${isActive}">
        <span class="multi-dev-dot ${dotClass}"></span>
        <span class="multi-dev-name">${_esc(d.name || id)}</span>
        <span class="multi-dev-pct tabnum">${icon} ${pct}</span>
      </button>
    `;
  }).join('');

  strip.querySelectorAll('[data-switch-device]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.switchDevice;
      if (targetId && targetId !== String(store.get('deviceId'))) {
        window.switchDevice?.(targetId);
      }
    });
  });
}

// ─── Main render ──────────────────────────────────────────────

function _render(status) {
  if (!status) return;
  _renderTime = Date.now();

  const r = status.latestReading || {};
  const pct      = Math.round(r.percent ?? 0);
  const ac       = r.acConnected ?? true;
  const charging = r.charging ?? false;
  const mt5      = r.mt5Running ?? false;
  const lastSeen = status.lastSeenAt;

  // 0 — Maintenance banner
  _renderMaintenanceBanner(status);

  // 1 — Ring gauge
  if (_gauge) _gauge.update({ percent: pct, acConnected: ac, charging });

  // 2 — Status banner
  const banner = statusBanner(status);
  const bannerEl = document.getElementById('status-banner');
  if (bannerEl) {
    const devices = store.get('devices') || [];
    const deviceId = store.get('deviceId');
    const device = devices.find(d => String(d._id) === String(deviceId));
    const deviceLabel = device?.name || r.hostname || 'Device';
    bannerEl.textContent = `${deviceLabel} — ${banner.text}`;
    bannerEl.setAttribute('data-state', banner.state);
  }

  // 3 — Chips
  _renderChips({ ac, charging, mt5, lastSeen, agentVersion: r.agentVersion, latencyMs: r.internetLatencyMs });

  // 4 — Runway / Charging ETA card
  _renderRunway(status);

  // 5 — System health telemetry card
  _renderTelemetry(r);

  // 6 — Sparkline (throttled: only refetch when device or lastSeenAt changes)
  _maybeLoadSparkline(status.deviceId || store.get('deviceId'), lastSeen);

  // 7 — Diagnosis card
  _renderDiagnosis(status);

  // 8 — Glance mode sync
  if (_glanceActive) _syncGlance(pct, ac, charging);

  // 9 — Document title
  if (!_takeoverActive) {
    document.title = `${pct}% — VoltWatch`;
  }
}

// ─── Maintenance banner ───────────────────────────────────────

function _renderMaintenanceBanner(status) {
  const el = document.getElementById('maintenance-banner');
  const btn = document.getElementById('btn-maintenance');
  if (!el) return;

  const until = status.plannedStopUntil ? new Date(status.plannedStopUntil) : null;
  const remainSec = until ? Math.round((until.getTime() - (Date.now() + (store.get('clockOffsetMs') || 0))) / 1000) : 0;

  if (until && remainSec > 0) {
    el.style.display = 'flex';
    el.innerHTML = `
      <span>🛠 Maintenance mode active — offline alerts muted for <strong>${formatDuration(remainSec)}</strong></span>
      <button class="btn btn-ghost btn-sm" id="btn-end-maint-inline">End now</button>
    `;
    el.querySelector('#btn-end-maint-inline')?.addEventListener('click', () => _applyMaintenance(0));
    if (btn) btn.textContent = '🛠 Maintenance (On)';
  } else {
    el.style.display = 'none';
    if (btn) btn.textContent = '🛠 Maintenance';
  }
}

// ─── Chips ───────────────────────────────────────────────────

function _renderChips({ ac, charging, mt5, lastSeen, agentVersion, latencyMs }) {
  const row = document.getElementById('chips-row');
  if (!row) return;

  const settings = store.get('settings') || {};
  const offSec = settings.offlineThresholdSec ?? 180;
  const agentTimeAgo = timeAgo(lastSeen);
  const agentOnline  = _isRecent(lastSeen, offSec);
  const watchedList  = settings.watchedProcesses || ['terminal64.exe', 'terminal.exe'];
  const appLabel     = watchedList.some(n => /terminal/i.test(n)) && watchedList.length <= 2
    ? 'MT5'
    : 'Apps';

  row.innerHTML = `
    <span class="chip ${ac ? 'chip-ok' : 'chip-warning'}">
      ${ac ? '🔌' : '🔋'} ${ac ? (charging ? 'Charging' : 'AC on') : 'Battery'}
    </span>
    <span class="chip ${mt5 ? 'chip-ok' : 'chip-warning'}">
      📈 ${appLabel} ${mt5 ? 'running' : 'not running'}
    </span>
    <span class="chip ${agentOnline ? 'chip-ok' : 'chip-warning'}" title="Last heartbeat">
      <span class="dot" style="animation: ${agentOnline ? 'pulse-dot 2s infinite' : 'none'}"></span>
      ${agentTimeAgo}
    </span>
    ${latencyMs != null ? `<span class="chip" title="Agent-to-backend latency">📶 ${Math.round(latencyMs)}ms</span>` : ''}
    ${agentVersion ? `<span class="chip">v${_esc(agentVersion)}</span>` : ''}
  `;
}

// ─── Runway & Charging ETA ────────────────────────────────────

function _renderRunway(status) {
  const card = document.getElementById('runway-card');
  if (!card) return;

  const r = status.latestReading || {};

  if (r.acConnected) {
    const secsToFull = status.secsToFull ?? null;
    const chargeRate = status.chargeRatePctPerHour ?? null;
    const fullStr    = secsToFull ? formatDuration(secsToFull) : null;
    const fullAt     = secsToFull ? shutdownTime(secsToFull) : null;

    card.innerHTML = `
      <div class="card-header"><div class="card-title">Battery &amp; Charging</div></div>
      <div class="runway-main">
        <span class="runway-time">${r.charging ? (fullStr ? `Full in ${fullStr}` : 'Charging') : 'Plugged in'}</span>
      </div>
      <div class="runway-row">
        <span class="label">Status</span>
        <span class="value">${r.charging ? 'Actively charging' : 'Not charging (full / cap)'}</span>
      </div>
      ${fullAt ? `<div class="runway-row"><span class="label">Estimated full at</span><span class="value">${fullAt}</span></div>` : ''}
      ${chargeRate != null ? `<div class="runway-row"><span class="label">Charge speed</span><span class="value">+${chargeRate.toFixed(1)}% / hr</span></div>` : ''}
    `;
    return;
  }

  // On battery — use backend's top-level trendSecsLeft, predictedEmptyAt, drainRatePctPerHour, windowsSecsLeft
  const trendSecs = status.trendSecsLeft ?? null;
  const winSecs   = status.windowsSecsLeft ?? r.secsLeft ?? null;
  const drainPct  = status.drainRatePctPerHour ?? null;

  const trendStr  = trendSecs ? `About ${formatDuration(trendSecs)}` : (winSecs ? `About ${formatDuration(winSecs)}` : 'Calculating…');
  const subLabel  = trendSecs ? 'remaining (live trend)' : (winSecs ? 'remaining (OS estimate)' : 'collecting samples');
  const winStr    = winSecs ? formatDuration(winSecs) : '—';
  const shutTime  = status.predictedEmptyAt
    ? new Date(status.predictedEmptyAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : (trendSecs ? shutdownTime(trendSecs) : null);

  const drainInfo = drainPct != null
    ? `Draining ~${drainPct.toFixed(1)}% / hr`
    : formatDrainInfo(status.drainRate);

  const cycleDrain = status.batteryCycleDrainPct != null
    ? `${Math.round(status.batteryCycleDrainPct)}% used this outage`
    : null;

  card.innerHTML = `
    <div class="card-header"><div class="card-title">Runway</div></div>
    <div class="runway-main">
      <span class="runway-time">${trendStr}</span>
      <span class="runway-label">${subLabel}</span>
    </div>
    ${shutTime ? `<div class="runway-row"><span class="label">Predicted shutdown</span><span class="value">${shutTime}</span></div>` : ''}
    ${winStr !== '—' ? `<div class="runway-row"><span class="label">OS estimate</span><span class="value">${winStr}</span></div>` : ''}
    ${status.onBatterySince ? `<div class="runway-row"><span class="label">On battery since</span><span class="value">${timeAgo(status.onBatterySince)}</span></div>` : ''}
    ${(drainInfo || cycleDrain) ? `<div class="runway-row" style="font-size:var(--text-xs);color:var(--text-muted)"><span>${_esc(drainInfo || '')}</span><span>${_esc(cycleDrain || '')}</span></div>` : ''}
  `;
}

// ─── System Health Telemetry Card ─────────────────────────────

function _renderTelemetry(r) {
  const card = document.getElementById('telemetry-card');
  if (!card) return;

  const hasMetrics = r.cpuPercent != null || r.ramPercent != null || r.diskPercent != null || r.internetLatencyMs != null;
  const watched    = Array.isArray(r.watchedStatus) && r.watchedStatus.length > 0 ? r.watchedStatus : null;

  if (!hasMetrics && !watched) {
    card.style.display = 'none';
    return;
  }

  const bar = (label, val, unit = '%') => {
    if (val == null) return '';
    const v = Math.round(val);
    const tone = v >= 90 ? 'var(--c-critical)' : v >= 75 ? 'var(--c-warning)' : 'var(--c-ok)';
    return `
      <div class="telem-metric">
        <div class="telem-metric-head">
          <span>${label}</span>
          <strong class="tabnum">${v}${unit}</strong>
        </div>
        <div class="telem-bar-track">
          <div class="telem-bar-fill" style="width:${Math.min(100, Math.max(0, v))}%;background:${tone}"></div>
        </div>
      </div>
    `;
  };

  const latencyHtml = r.internetLatencyMs != null ? `
    <div class="telem-metric">
      <div class="telem-metric-head">
        <span>Latency</span>
        <strong class="tabnum">${Math.round(r.internetLatencyMs)} ms</strong>
      </div>
      <div class="telem-bar-track">
        <div class="telem-bar-fill" style="width:${Math.min(100, Math.round((r.internetLatencyMs / 1000) * 100))}%;background:${r.internetLatencyMs > 500 ? 'var(--c-warning)' : 'var(--c-info)'}"></div>
      </div>
    </div>
  ` : '';

  const watchedHtml = watched ? `
    <div class="telem-watched">
      <div class="telem-watched-lbl">Watched processes</div>
      <div class="telem-watched-chips">
        ${watched.map(w => `
          <span class="chip ${w.running ? 'chip-ok' : 'chip-warning'}" style="font-size:var(--text-xs)">
            ${w.running ? '●' : '○'} ${_esc(w.name)}
          </span>
        `).join('')}
      </div>
    </div>
  ` : '';

  card.style.display = 'block';
  card.innerHTML = `
    <div class="card-header"><div class="card-title">System Health</div></div>
    ${hasMetrics ? `
      <div class="telem-grid">
        ${bar('CPU', r.cpuPercent)}
        ${bar('RAM', r.ramPercent)}
        ${bar('Disk', r.diskPercent)}
        ${latencyHtml}
      </div>
    ` : ''}
    ${watchedHtml}
  `;
}

// ─── Throttled 60-min Sparkline ───────────────────────────────

async function _maybeLoadSparkline(deviceId, lastSeenAt) {
  if (!_sparkline || !deviceId) return;

  const now = Date.now();
  const deviceChanged = String(deviceId) !== String(_sparklineDeviceId);
  const seenChanged   = lastSeenAt && String(lastSeenAt) !== String(_sparklineLastSeen);
  const intervalDue   = now - _sparklineFetchedAt >= SPARKLINE_MIN_INTERVAL_MS;

  if (!deviceChanged && !seenChanged && _sparklineFetchedAt > 0) return;
  if (!deviceChanged && !intervalDue && _sparklineFetchedAt > 0) return;

  _sparklineDeviceId  = deviceId;
  _sparklineLastSeen  = lastSeenAt || null;
  _sparklineFetchedAt = now;

  try {
    const data   = await api.get(`/devices/${deviceId}/readings?range=1h`);
    const points = data?.points || [];
    const readings = points.map(p => ({ ...p, deviceTime: p.t }));
    const events = [];
    for (let i = 1; i < readings.length; i++) {
      const prev = readings[i - 1];
      const curr = readings[i];
      if (prev.acConnected !== null && curr.acConnected !== null && prev.acConnected !== curr.acConnected) {
        events.push({
          deviceTime: curr.deviceTime,
          event: curr.acConnected ? 'ac_connected' : 'ac_disconnected',
        });
      }
    }
    _sparkline.update(readings, events);
  } catch { /* silent — sparkline stays at previous state */ }
}

// ─── Offline Diagnosis card ───────────────────────────────────

function _renderDiagnosis(status) {
  const card = document.getElementById('diagnosis-card');
  if (!card) return;

  const st = String(status.deviceStatus || '').toUpperCase();
  const isStale   = st === 'STALE';
  const isOffline = st === 'OFFLINE';

  if (!isStale && !isOffline) {
    card.style.display = 'none';
    return;
  }

  card.style.display = 'block';
  const d = status.diagnosis || {};
  const silentSec = status.silentForSec ?? (
    status.lastSeenAt
      ? Math.max(0, Math.round((Date.now() + (store.get('clockOffsetMs') || 0) - new Date(status.lastSeenAt).getTime()) / 1000))
      : 0
  );

  const causeText = d.likelyCause || d.cause || null;
  const confLabel = typeof d.confidence === 'number'
    ? `${Math.round(d.confidence * 100)}% confidence`
    : (typeof d.confidence === 'string' && d.confidence ? d.confidence : '');

  const reasons = (d.reasons || []).map(r => `<li>${_esc(r)}</li>`).join('');
  const checks = [
    'Check home power / circuit breaker',
    'Check home Wi-Fi router / ISP',
    'Check if the laptop went to sleep or shut down',
    'Verify the VoltWatch agent is running on the laptop',
  ].map(c => `<li>${_esc(c)}</li>`).join('');

  card.innerHTML = `
    <div class="card-header">
      <div class="card-title">⚠ ${isOffline ? 'Offline Diagnosis' : 'Connection Stale'}</div>
    </div>
    <div class="silent-counter tabnum" aria-live="polite">${formatDuration(silentSec)}</div>
    <div class="offline-since">Silent since ${timeAgo(status.lastSeenAt)}</div>

    ${causeText ? `
      <div class="cause-badge" style="margin-top:var(--space-3)">
        ${_esc(causeText)}${confLabel ? ` <span style="opacity:0.75">(${_esc(confLabel)})</span>` : ''}
      </div>
    ` : ''}

    ${reasons ? `
      <div style="margin-top:var(--space-2);font-size:var(--text-sm);font-weight:600;color:var(--text-secondary)">Signals:</div>
      <ul class="reasons-list">${reasons}</ul>
    ` : ''}

    <div style="margin-top:var(--space-3);font-size:var(--text-sm);font-weight:600;color:var(--text-secondary)">What to try:</div>
    <ul class="try-list">${checks}</ul>
  `;
}

// ─── Alerts strip ─────────────────────────────────────────────

function _renderAlerts(alertsList) {
  const strip = document.getElementById('alerts-strip');
  if (!strip) return;

  const active = (alertsList || []).filter(a => !a.acknowledgedAt && a.state !== 'resolved');

  if (!active.length) {
    strip.style.display = 'none';
    _handleCriticalTakeover(false);
    document.querySelectorAll('.alert-badge').forEach(b => { b.style.display = 'none'; });
    return;
  }

  strip.style.display = 'block';
  strip.innerHTML = `
    <div class="active-alerts-strip-title">🚨 Active alerts (${active.length})</div>
    ${active.map(a => _alertItemHTML(a)).join('')}
  `;

  strip.querySelectorAll('[data-ack]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try { await alertsApi.acknowledge(btn.dataset.ack); } catch (e) { notify.toast({ title: 'Error', message: e.message, severity: 'warning' }); }
    });
  });

  strip.querySelectorAll('[data-snooze]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try { await alertsApi.snooze(btn.dataset.snooze, 10); } catch (e) { notify.toast({ title: 'Error', message: e.message, severity: 'warning' }); }
    });
  });

  const hasCritical = active.some(a => a.severity === 'critical');
  _handleCriticalTakeover(hasCritical, active.find(a => a.severity === 'critical'));

  document.querySelectorAll('.alert-badge').forEach(b => {
    b.textContent = active.length;
    b.style.display = active.length ? '' : 'none';
  });
}

function _alertItemHTML(a) {
  const sev = a.severity === 'critical' ? 'critical' : (a.severity === 'high' || a.severity === 'warning') ? 'warning' : 'info';
  const icon = sev === 'critical' ? '🔴' : sev === 'warning' ? '⚠️' : 'ℹ️';
  return `
    <div class="alert-item" data-severity="${sev}">
      <span class="alert-item-icon">${icon}</span>
      <div class="alert-item-body">
        <div class="alert-item-msg">${_esc(a.message || a.type)}</div>
        <div class="alert-item-time">${timeAgo(a.createdAt || a.firedAt)}</div>
        <div class="alert-item-actions">
          <button class="btn btn-sm btn-ghost" data-ack="${a._id}">Acknowledge</button>
          <button class="btn btn-sm btn-ghost" data-snooze="${a._id}">Snooze 10m</button>
        </div>
      </div>
    </div>
  `;
}

// ─── Critical takeover ─────────────────────────────────────────

function _wireCriticalTakeover() {
  const to = document.getElementById('critical-takeover');
  if (!to) return;

  to.querySelector('#to-ack')?.addEventListener('click', async () => {
    const alerts = store.get('alerts') || [];
    const crit   = alerts.find(a => a.severity === 'critical' && !a.acknowledgedAt);
    if (crit) try { await alertsApi.acknowledge(crit._id); } catch { /* ignore */ }
    _dismissTakeover();
  });

  to.querySelector('#to-snooze')?.addEventListener('click', async () => {
    const alerts = store.get('alerts') || [];
    const crit   = alerts.find(a => a.severity === 'critical' && !a.acknowledgedAt);
    if (crit) try { await alertsApi.snooze(crit._id, 10); } catch { /* ignore */ }
    _dismissTakeover();
  });
}

function _handleCriticalTakeover(hasCritical, alert) {
  if (hasCritical && !_takeoverActive) {
    _showTakeover(alert);
  } else if (!hasCritical && _takeoverActive) {
    _dismissTakeover();
  }
}

function _showTakeover(alert) {
  _takeoverActive = true;
  const to = document.getElementById('critical-takeover');
  if (!to) return;

  const status = store.get('status') || {};
  const r  = status.latestReading || {};
  const pct = Math.round(r.percent ?? 0);
  const shutdownT = status.predictedEmptyAt
    ? new Date(status.predictedEmptyAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : (status.trendSecsLeft ? shutdownTime(status.trendSecsLeft) : null);

  to.querySelector('.takeover-pct').textContent   = `${pct}%`;
  to.querySelector('.takeover-label').textContent = alert?.message || 'Critical battery!';
  to.querySelector('.takeover-subtext').textContent =
    shutdownT ? `Predicted shutdown at ${shutdownT}` : 'Connect charger immediately';

  to.classList.add('active', 'flashing');
  sound.playAlarm();

  let _flip = false;
  _titleInterval = setInterval(() => {
    document.title = _flip ? `🔴 CRITICAL ${pct}% — VoltWatch` : `⚠ ${pct}% LOW BATTERY`;
    _flip = !_flip;
  }, 800);

  if (!sound.isArmed()) {
    document.getElementById('arm-sound-prompt')?.classList.add('visible');
  }
}

function _dismissTakeover() {
  _takeoverActive = false;
  const to = document.getElementById('critical-takeover');
  if (to) to.classList.remove('active', 'flashing');
  sound.stopAlarm();
  if (_titleInterval) { clearInterval(_titleInterval); _titleInterval = null; }
  document.title = 'VoltWatch';
}

// ─── Arm sound prompt ─────────────────────────────────────────

function _wireArmSound() {
  const prompt = document.getElementById('arm-sound-prompt');
  if (!prompt) return;
  prompt.addEventListener('click', () => {
    sound.arm();
    localStorage.setItem('vw-alarm-armed', 'true');
    prompt.classList.remove('visible');
    if (_takeoverActive) sound.playAlarm();
    notify.toast({ title: 'Alarm armed', message: 'Sound will play for critical alerts.', severity: 'ok', duration: 3000 });
  });
}

// ─── Maintenance modal (one-tap planned stop from mobile) ─────

async function _applyMaintenance(minutes) {
  const deviceId = store.get('deviceId');
  if (!deviceId) return;
  try {
    await devicesApi.setMaintenance(deviceId, minutes);
    notify.toast({
      title: minutes > 0 ? 'Maintenance window active' : 'Maintenance ended',
      message: minutes > 0
        ? `Offline alerts muted for ${minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`}.`
        : 'Normal monitoring resumed.',
      severity: 'ok',
      duration: 3000,
    });
    window.__vw?.poller?.refresh();
  } catch (e) {
    notify.toast({ title: 'Failed to update maintenance', message: e.message, severity: 'warning' });
  }
}

function _openMaintenanceModal() {
  const status = store.get('status') || {};
  const isActive = status.plannedStopUntil && new Date(status.plannedStopUntil) > new Date();

  const modal = document.createElement('div');
  modal.className = 'confirm-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = `
    <div class="confirm-modal-box" style="max-width:360px">
      <div class="confirm-modal-title">🛠 Planned Maintenance Window</div>
      <p style="font-size:var(--text-sm);color:var(--text-secondary);margin-bottom:var(--space-4)">
        Temporarily mute <strong>HEARTBEAT_LOST</strong> and battery alerts while restarting or servicing your laptop remotely.
      </p>
      <div class="maint-preset-grid">
        <button class="btn btn-ghost btn-sm" data-min="15">15 min</button>
        <button class="btn btn-ghost btn-sm" data-min="30">30 min</button>
        <button class="btn btn-ghost btn-sm" data-min="60">1 hour</button>
        <button class="btn btn-ghost btn-sm" data-min="120">2 hours</button>
        <button class="btn btn-ghost btn-sm" data-min="240">4 hours</button>
        <button class="btn btn-ghost btn-sm" data-min="480">8 hours</button>
      </div>
      <div class="confirm-modal-actions" style="margin-top:var(--space-4)">
        ${isActive ? `<button class="btn btn-primary btn-sm" id="maint-clear">End maintenance now</button>` : ''}
        <button class="btn btn-ghost btn-sm" id="maint-close">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  modal.querySelectorAll('[data-min]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mins = parseInt(btn.dataset.min, 10);
      modal.remove();
      await _applyMaintenance(mins);
    });
  });
  modal.querySelector('#maint-clear')?.addEventListener('click', async () => {
    modal.remove();
    await _applyMaintenance(0);
  });
  modal.querySelector('#maint-close')?.addEventListener('click', () => modal.remove());
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
}

// ─── Interactive Pre-Travel Readiness Check (Away Mode) ───────

async function _openAwayReadinessModal() {
  const modal = document.createElement('div');
  modal.className = 'confirm-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = `
    <div class="confirm-modal-box" style="max-width:420px">
      <div class="confirm-modal-title">✈ Pre-Travel Readiness Check</div>
      <p style="font-size:var(--text-sm);color:var(--text-secondary);margin-bottom:var(--space-3)">
        Verify your trading rig and phone are ready before leaving home.
      </p>
      <div id="away-checks-list" class="away-checks-list">
        <div class="skeleton" style="height:160px"></div>
      </div>
      <div class="confirm-modal-actions" style="margin-top:var(--space-4);justify-content:space-between;flex-wrap:wrap;gap:var(--space-2)">
        <button class="btn btn-ghost btn-sm" id="away-test-push">🔔 Test Push</button>
        <button class="btn btn-primary btn-sm" id="away-close">Done</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  async function renderChecks() {
    const status   = store.get('status') || {};
    const settings = store.get('settings') || {};
    const r        = status.latestReading || {};
    const st       = String(status.deviceStatus || '').toUpperCase();

    const agentOk   = st === 'ONLINE';
    const powerOk   = r.acConnected === true;
    const mt5Ok     = r.mt5Running === true;
    const armedOk   = sound.isArmed();
    const repeatOk  = (settings.criticalRepeatMin ?? 5) > 0;

    let pushOk = false;
    try {
      const subs = await listSubscriptions();
      pushOk = subs.length > 0 || !!getCurrentSubscription();
    } catch { /* ignore */ }

    const checks = [
      {
        ok: agentOk,
        title: 'Agent online & reporting',
        detail: agentOk ? `Last seen ${timeAgo(status.lastSeenAt)}` : `Status: ${st || 'UNKNOWN'}`,
      },
      {
        ok: powerOk,
        title: 'Laptop plugged into AC power',
        detail: r.percent != null ? `${Math.round(r.percent)}% · ${powerOk ? 'AC connected' : 'Running on battery!'}` : 'No reading yet',
      },
      {
        ok: mt5Ok,
        title: 'Watched trading app running',
        detail: mt5Ok ? 'Active on laptop' : 'Not detected right now',
      },
      {
        ok: pushOk,
        title: 'Lock-screen Web Push enabled',
        detail: pushOk ? 'Device subscribed' : 'Enable push so alerts reach your lock screen',
        action: !pushOk && isPushSupported() ? { label: 'Enable push', id: 'away-fix-push' } : null,
      },
      {
        ok: armedOk,
        title: 'In-app alarm sound armed',
        detail: armedOk ? `Armed (${sound.getTone()})` : 'Tap to unlock browser audio',
        action: !armedOk ? { label: 'Arm now', id: 'away-fix-arm' } : null,
      },
      {
        ok: repeatOk,
        title: 'Critical alert repeat active',
        detail: repeatOk ? `Repeats every ${settings.criticalRepeatMin ?? 5} min` : 'Disabled in Settings',
        action: !repeatOk ? { label: 'Open Settings', id: 'away-fix-settings' } : null,
      },
    ];

    const passed = checks.filter(c => c.ok).length;
    const allPass = passed === checks.length;

    const listEl = modal.querySelector('#away-checks-list');
    if (!listEl) return;
    listEl.innerHTML = `
      <div class="away-summary ${allPass ? 'away-ready' : 'away-warn'}">
        ${allPass ? '✅ All systems ready for travel!' : `⚠ ${passed} / ${checks.length} checks passed`}
      </div>
      ${checks.map(c => `
        <div class="away-check-row">
          <span class="away-check-icon">${c.ok ? '✅' : '❌'}</span>
          <div class="away-check-body">
            <div class="away-check-title">${_esc(c.title)}</div>
            <div class="away-check-detail">${_esc(c.detail)}</div>
          </div>
          ${c.action ? `<button class="btn btn-ghost btn-sm" id="${c.action.id}">${c.action.label}</button>` : ''}
        </div>
      `).join('')}
    `;

    listEl.querySelector('#away-fix-arm')?.addEventListener('click', () => {
      sound.arm();
      localStorage.setItem('vw-alarm-armed', 'true');
      sound.previewTone();
      renderChecks();
    });

    listEl.querySelector('#away-fix-push')?.addEventListener('click', async () => {
      const res = await subscribePush();
      if (res === 'subscribed') notify.toast({ title: 'Push enabled', severity: 'ok', duration: 2500 });
      else notify.toast({ title: 'Push status', message: res, severity: 'warning' });
      renderChecks();
    });

    listEl.querySelector('#away-fix-settings')?.addEventListener('click', () => {
      modal.remove();
      router.go('#/settings');
    });
  }

  await renderChecks();

  modal.querySelector('#away-test-push')?.addEventListener('click', async () => {
    try {
      const res = await sendTestPush();
      notify.toast({ title: 'Test push sent', message: `Delivered to ${res.sent}/${res.total} device(s).`, severity: 'ok', duration: 3000 });
    } catch (e) {
      notify.toast({ title: 'Push test failed', message: e.message, severity: 'warning' });
    }
  });

  modal.querySelector('#away-close')?.addEventListener('click', () => modal.remove());
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
}

// ─── Quick actions ────────────────────────────────────────────

function _wireQuickActions() {
  document.getElementById('btn-away-check')?.addEventListener('click', _openAwayReadinessModal);
  document.getElementById('btn-maintenance')?.addEventListener('click', _openMaintenanceModal);

  document.getElementById('btn-wake-lock')?.addEventListener('click', async () => {
    await _toggleWakeLock();
  });

  document.getElementById('btn-glance')?.addEventListener('click', () => {
    _enterGlance();
  });

  document.getElementById('btn-test-alarm')?.addEventListener('click', async () => {
    if (!sound.isArmed()) {
      const wasArmed = localStorage.getItem('vw-alarm-armed') === 'true';
      notify.toast({
        title: 'Arm sound first',
        message: wasArmed
          ? 'Audio resets on reload — go to Settings → Alarm and tap "Tap to re-arm".'
          : 'Tap the arm prompt to unlock audio.',
        severity: 'info',
        duration: 4000,
      });
      return;
    }
    await sound.playAlarm();
    setTimeout(() => sound.stopAlarm(), 2000);
  });

  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    _sparklineFetchedAt = 0; // force sparkline refresh on explicit user tap
    window.__vw?.poller?.refresh();
  });
}

// Wake lock
async function _toggleWakeLock() {
  const btn = document.getElementById('btn-wake-lock');
  if (_wakeLock) {
    await _releaseWakeLock();
    btn && (btn.textContent = '☀ Keep awake');
    notify.toast({ title: 'Wake lock released', severity: 'info', duration: 2000 });
  } else {
    try {
      _wakeLock = await navigator.wakeLock?.request('screen');
      btn && (btn.textContent = '🔆 Screen awake');
      notify.toast({ title: 'Screen will stay on', severity: 'ok', duration: 2000 });
      _wakeLock.addEventListener('release', () => {
        _wakeLock = null;
        btn && (btn.textContent = '☀ Keep awake');
      });
    } catch {
      notify.toast({ title: 'Wake lock unavailable', severity: 'warning', duration: 3000 });
    }
  }
}

async function _releaseWakeLock() {
  if (_wakeLock) { await _wakeLock.release().catch(() => {}); _wakeLock = null; }
}

// ─── Glance mode ──────────────────────────────────────────────

function _wireGlanceMode() {
  const glance = document.getElementById('glance-mode');
  if (!glance) return;
  glance.addEventListener('click', _exitGlance);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') _exitGlance(); });
}

function _enterGlance() {
  const status = store.get('status') || {};
  const r = status.latestReading || {};
  _syncGlance(Math.round(r.percent || 0), r.acConnected, r.charging);
  const glance = document.getElementById('glance-mode');
  if (glance) glance.classList.add('active');
  _glanceActive = true;
}

function _exitGlance() {
  document.getElementById('glance-mode')?.classList.remove('active');
  _glanceActive = false;
}

function _syncGlance(pct, ac, charging) {
  const glance = document.getElementById('glance-mode');
  if (!glance || !_glanceActive) return;
  const colour = gaugeColour(pct, ac, charging);
  glance.style.setProperty('background', colour);
  glance.querySelector('.glance-pct').textContent = `${pct}%`;
  const { text } = powerState({ percent: pct, acConnected: ac, charging });
  glance.querySelector('.glance-state').textContent = text;
}

// ─── Pull to refresh ──────────────────────────────────────────

function _wirePullToRefresh() {
  const main = document.getElementById('main-content');
  if (!main) return;

  let startY = 0, pulling = false;
  const indicator = document.getElementById('ptr-indicator');

  main.addEventListener('touchstart', e => {
    if (main.scrollTop === 0) { startY = e.touches[0].pageY; pulling = true; }
  }, { passive: true });

  main.addEventListener('touchmove', e => {
    if (!pulling) return;
    const dy = e.touches[0].pageY - startY;
    if (dy > 40 && indicator) indicator.classList.add('visible');
  }, { passive: true });

  main.addEventListener('touchend', () => {
    if (pulling && indicator?.classList.contains('visible')) {
      _sparklineFetchedAt = 0;
      window.__vw?.poller?.refresh();
      setTimeout(() => indicator.classList.remove('visible'), 600);
    }
    pulling = false;
  });
}

// ─── Time ticker ──────────────────────────────────────────────

function _tickTimeAgo() {
  const status = store.get('status');
  if (!status) return;

  const counter = document.querySelector('.silent-counter');
  if (counter && status.silentForSec != null) {
    const elapsed = status.silentForSec + Math.round((Date.now() - _renderTime) / 1000);
    counter.textContent = formatDuration(elapsed);
  }

  const chipRow = document.getElementById('chips-row');
  if (chipRow) {
    const span = chipRow.querySelector('[title="Last heartbeat"]');
    if (span && status.lastSeenAt) {
      const dot = span.querySelector('.dot');
      span.textContent = timeAgo(status.lastSeenAt);
      if (dot) span.prepend(dot);
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────

function _isRecent(ts, thresholdSec) {
  if (!ts) return false;
  const offset = store.get('clockOffsetMs') || 0;
  return (Date.now() + offset - new Date(ts).getTime()) < thresholdSec * 1000;
}

function _esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
