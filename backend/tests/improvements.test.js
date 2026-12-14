import request from 'supertest';
import { createApp } from '../src/app.js';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  createTestUser,
  createTestDevice,
  loginAndGetCookie,
  makeHeartbeat,
} from './helpers/setup.js';
import { Reading } from '../src/models/Reading.js';
import { PowerEvent } from '../src/models/PowerEvent.js';

let app;

beforeAll(async () => {
  await connectTestDb();
  app = createApp();
});

afterAll(async () => {
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
});

describe('Performance, UX & New Features', () => {
  test('GET /api/v1/health uses serverTime for lastReadingAt and deadManWarning', async () => {
    const { user } = await createTestUser();
    const { device, token } = await createTestDevice('Rig', user._id);

    await request(app)
      .post('/api/v1/agent/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send(makeHeartbeat())
      .expect(200);

    const res = await request(app).get('/api/v1/health').expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.lastReadingAt).toBeTruthy();
    expect(res.body.deadManWarning).toBe(false);
  });

  test('Heartbeat ingests system telemetry & watchedStatus and returns watchedProcesses config', async () => {
    const { user, password } = await createTestUser();
    const { device, token } = await createTestDevice('Trading Rig', user._id);
    const cookie = await loginAndGetCookie(request(app), user.email, password);

    // Update watchedProcesses via settings
    const putRes = await request(app)
      .put('/api/v1/settings')
      .set('Cookie', cookie)
      .set('X-Requested-With', 'voltwatch')
      .send({ watchedProcesses: ['terminal64.exe', 'ctrader.exe'], alarmSound: 'pulse', weeklyDigestEnabled: true })
      .expect(200);

    expect(putRes.body.settings.watchedProcesses).toEqual(['terminal64.exe', 'ctrader.exe']);
    expect(putRes.body.settings.alarmSound).toBe('pulse');
    expect(putRes.body.settings.weeklyDigestEnabled).toBe(true);
    expect(putRes.body.settings.configVersion).toBe(2);

    // Send heartbeat with telemetry & watchedStatus array (contains dotted .exe names)
    const hbRes = await request(app)
      .post('/api/v1/agent/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send(makeHeartbeat({
        cpuPercent: 34.5,
        ramPercent: 61.2,
        diskPercent: 48.0,
        watchedStatus: [
          { name: 'terminal64.exe', running: true },
          { name: 'ctrader.exe', running: false },
        ],
      }))
      .expect(200);

    expect(hbRes.body.config.watchedProcesses).toEqual(['terminal64.exe', 'ctrader.exe']);

    const statusRes = await request(app)
      .get(`/api/v1/devices/${device._id}/status`)
      .set('Cookie', cookie)
      .expect(200);

    expect(statusRes.body.latestReading.cpuPercent).toBe(34.5);
    expect(statusRes.body.latestReading.ramPercent).toBe(61.2);
    expect(statusRes.body.latestReading.diskPercent).toBe(48.0);
    expect(statusRes.body.latestReading.watchedStatus).toEqual([
      { name: 'terminal64.exe', running: true },
      { name: 'ctrader.exe', running: false },
    ]);
  });

  test('POST /api/v1/devices/:id/maintenance sets and clears plannedStopUntil', async () => {
    const { user, password } = await createTestUser();
    const { device, token } = await createTestDevice('Rig', user._id);
    const cookie = await loginAndGetCookie(request(app), user.email, password);

    await request(app)
      .post('/api/v1/agent/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send(makeHeartbeat())
      .expect(200);

    // Activate 30-min maintenance
    const mOn = await request(app)
      .post(`/api/v1/devices/${device._id}/maintenance`)
      .set('Cookie', cookie)
      .set('X-Requested-With', 'voltwatch')
      .send({ minutes: 30 })
      .expect(200);
    expect(mOn.body.plannedStopUntil).toBeTruthy();

    const stOn = await request(app)
      .get(`/api/v1/devices/${device._id}/status`)
      .set('Cookie', cookie)
      .expect(200);
    expect(stOn.body.deviceStatus).toBe('PLANNED_STOP');
    expect(stOn.body.plannedStopUntil).toBeTruthy();

    // Clear maintenance
    await request(app)
      .post(`/api/v1/devices/${device._id}/maintenance`)
      .set('Cookie', cookie)
      .set('X-Requested-With', 'voltwatch')
      .send({ minutes: 0 })
      .expect(200);

    const stOff = await request(app)
      .get(`/api/v1/devices/${device._id}/status`)
      .set('Cookie', cookie)
      .expect(200);
    expect(stOff.body.deviceStatus).toBe('ONLINE');
    expect(stOff.body.plannedStopUntil).toBeNull();
  });

  test('Status computes charging ETA (secsToFull) when charging', async () => {
    const { user, password } = await createTestUser();
    const { device, token } = await createTestDevice('Rig', user._id);
    const cookie = await loginAndGetCookie(request(app), user.email, password);

    const now = Date.now();
    // Seed 5 charging readings rising 50% -> 58% over 8 minutes (~60%/hr)
    await Reading.insertMany([0, 1, 2, 3, 4].map((i) => ({
      deviceId: device._id,
      userId: user._id,
      readingId: crypto.randomUUID(),
      deviceTime: new Date(now - (10 - i * 2) * 60_000),
      serverTime: new Date(now - (10 - i * 2) * 60_000),
      percent: 50 + i * 2,
      charging: true,
      acConnected: true,
      mt5Running: true,
      uptimeSec: 1000 + i * 120,
    })));

    await request(app)
      .post('/api/v1/agent/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send(makeHeartbeat({ percent: 60, charging: true, acConnected: true }))
      .expect(200);

    const stRes = await request(app)
      .get(`/api/v1/devices/${device._id}/status`)
      .set('Cookie', cookie)
      .expect(200);

    expect(stRes.body.power).toBe('CHARGING');
    expect(stRes.body.secsToFull).toBeGreaterThan(0);
    expect(stRes.body.chargeRatePctPerHour).toBeGreaterThan(0);
  });

  test('GET /api/v1/devices/:id/insights supports 24h natively with joint timezone heatmap and batteryHealth', async () => {
    const { user, password } = await createTestUser();
    const { device } = await createTestDevice('Rig', user._id);
    const cookie = await loginAndGetCookie(request(app), user.email, password);

    const now = Date.now();
    await PowerEvent.create({
      deviceId: device._id,
      userId: user._id,
      type: 'AC_DISCONNECTED',
      at: new Date(now - 2 * 3_600_000),
      percent: 88,
    });

    const res = await request(app)
      .get(`/api/v1/devices/${device._id}/insights?range=24h`)
      .set('Cookie', cookie)
      .expect(200);

    expect(res.body.insights.range).toBe('24h');
    expect(res.body.insights.powerCuts.count).toBe(1);
    expect(res.body.insights.powerCuts.byDay).toHaveLength(1);
    expect(res.body.insights.heatmap.matrix).toHaveLength(7);
    expect(res.body.insights.heatmap.matrix.flat().reduce((a, b) => a + b, 0)).toBe(1);
    expect(res.body.insights.batteryHealth).toBeDefined();
  });

  test('POST /api/v1/settings/digest/send-now succeeds in dev mode without BREVO_API_KEY', async () => {
    const { user, password } = await createTestUser();
    await createTestDevice('Rig', user._id);
    const cookie = await loginAndGetCookie(request(app), user.email, password);

    const res = await request(app)
      .post('/api/v1/settings/digest/send-now')
      .set('Cookie', cookie)
      .set('X-Requested-With', 'voltwatch')
      .send({})
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.sent).toBe(true);
    expect(res.body.deviceCount).toBe(1);
  });
});

