/**
 * sound.js — Web Audio API alarm system with selectable tones.
 *
 * Mobile browsers block audio until a user gesture. We require the user to
 * "arm" the alarm with one tap before any sound plays.
 *
 * Supported tones: 'siren' | 'pulse' | 'beep' | 'chime'
 */

let _ctx = null;
let _armed = false;
let _volume = 0.8;
let _tone = 'siren';
let _alarmInterval = null;

const VALID_TONES = new Set(['siren', 'pulse', 'beep', 'chime']);

function _getCtx() {
  if (!_ctx) _ctx = new (window.AudioContext || window.webkitAudioContext)();
  return _ctx;
}

function _resume() {
  const ctx = _getCtx();
  if (ctx.state === 'suspended') return ctx.resume();
  return Promise.resolve();
}

/** Play a synthesised tone burst */
function _playTone(frequency, duration, type = 'sine', gain = 1.0, endFreq = null) {
  const ctx = _getCtx();
  const now = ctx.currentTime;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, now);
  g.gain.linearRampToValueAtTime(Math.max(0.001, _volume * gain), now + 0.015);
  g.gain.exponentialRampToValueAtTime(0.001, now + duration);
  g.connect(ctx.destination);

  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, now);
  if (endFreq != null) {
    osc.frequency.linearRampToValueAtTime(endFreq, now + duration);
  }
  osc.connect(g);
  osc.start(now);
  osc.stop(now + duration);
}

/** Tone patterns */
function _playPattern(tone = _tone) {
  switch (tone) {
    case 'pulse':
      // Crisp radar triple-pulse
      _playTone(980, 0.12, 'triangle', 0.75);
      setTimeout(() => _playTone(980, 0.12, 'triangle', 0.75), 160);
      setTimeout(() => _playTone(1320, 0.24, 'triangle', 0.85), 320);
      break;

    case 'beep':
      // Urgent high-contrast alarm beeps
      _playTone(1046, 0.14, 'square', 0.55);
      setTimeout(() => _playTone(1318, 0.14, 'square', 0.65), 180);
      setTimeout(() => _playTone(1046, 0.18, 'square', 0.55), 360);
      break;

    case 'chime':
      // Gentle yet clear 3-note harmonic chime
      _playTone(587.3, 0.25, 'sine', 0.55);
      setTimeout(() => _playTone(880, 0.28, 'sine', 0.60), 180);
      setTimeout(() => _playTone(1174.6, 0.38, 'sine', 0.50), 360);
      break;

    case 'siren':
    default:
      // Sweeping dual-pitch emergency siren
      _playTone(680, 0.42, 'sawtooth', 0.50, 1180);
      setTimeout(() => _playTone(1180, 0.42, 'sawtooth', 0.50, 680), 430);
      break;
  }
}

/** Soft chime for non-critical notifications */
function _softChime() {
  _playTone(660, 0.22, 'sine', 0.38);
  setTimeout(() => _playTone(880, 0.28, 'sine', 0.30), 140);
}

// ── Public API ────────────────────────────────────────────────

export const sound = {
  arm() {
    _armed = true;
    _resume().catch(() => {});
    // Play a silent buffer to unlock audio context on iOS
    const ctx = _getCtx();
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
    return this;
  },

  isArmed() { return _armed; },

  disarm() {
    _armed = false;
    this.stopAlarm();
    return this;
  },

  setVolume(v) {
    _volume = Math.max(0, Math.min(1, Number(v) || 0));
    return this;
  },

  setTone(tone) {
    if (VALID_TONES.has(tone)) _tone = tone;
    return this;
  },

  getTone() {
    return _tone;
  },

  /** Play a single one-shot preview of a tone (auto-arms from user gesture). */
  async previewTone(tone = _tone) {
    if (!_armed) this.arm();
    await _resume();
    _playPattern(VALID_TONES.has(tone) ? tone : _tone);
  },

  async playAlarm() {
    if (!_armed) return;
    await _resume();
    if (_alarmInterval) return;
    _playPattern(_tone);
    _alarmInterval = setInterval(() => _playPattern(_tone), 2200);
    if (navigator.vibrate) navigator.vibrate([300, 100, 300, 100, 600]);
  },

  stopAlarm() {
    if (_alarmInterval) {
      clearInterval(_alarmInterval);
      _alarmInterval = null;
    }
    if (navigator.vibrate) navigator.vibrate(0);
  },

  async playChime() {
    if (!_armed) return;
    await _resume();
    _softChime();
  },

  isAlarmPlaying() { return _alarmInterval !== null; },
};
