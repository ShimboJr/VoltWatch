/**
 * weeklyDigestJob.js — Weekly Power & Uptime Digest email scheduler.
 *
 * Checks once per hour for opted-in users (`settings.weeklyDigestEnabled === true`)
 * who have not received a digest in the past 7 days, computes 7-day insights across
 * all of their devices, and sends a formatted HTML summary via Brevo emailService.
 *
 * Also exports `sendDigestForUser(userId)` for on-demand "Send digest now" in Settings.
 */

import { User, DEFAULT_SETTINGS } from '../models/User.js';
import { Device } from '../models/Device.js';
import { computeInsights } from './insightsService.js';
import { sendWeeklyDigestEmail } from './emailService.js';
import { logger } from '../middleware/logger.js';

const WEEK_MS = 7 * 86_400_000;
const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * Find the peak outage (day + hour) window from a 7×24 Mon0 heatmap matrix.
 * @param {number[][]} matrix
 * @returns {string|null}
 */
function _findPeakWindow(matrix) {
  if (!Array.isArray(matrix)) return null;
  let maxVal = 0;
  let bestD = -1;
  let bestH = -1;
  for (let d = 0; d < matrix.length; d++) {
    for (let h = 0; h < (matrix[d]?.length || 0); h++) {
      if (matrix[d][h] > maxVal) {
        maxVal = matrix[d][h];
        bestD = d;
        bestH = h;
      }
    }
  }
  if (maxVal === 0 || bestD < 0) return null;
  const hStart = String(bestH).padStart(2, '0') + ':00';
  const hEnd   = String((bestH + 1) % 24).padStart(2, '0') + ':00';
  return `${DAY_LABELS[bestD]} ${hStart}–${hEnd} (${maxVal}×)`;
}

/**
 * Build and send the 7-day digest for a single user.
 *
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {{ manual?: boolean }} [opts]
 * @returns {Promise<{ sent: boolean, deviceCount: number }>}
 */
export async function sendDigestForUser(userId, { manual = false } = {}) {
  const user = await User.findById(userId);
  if (!user || !user.emailVerified) {
    return { sent: false, deviceCount: 0 };
  }

  const settings = { ...DEFAULT_SETTINGS, ...(user.settings || {}) };
  const devices  = await Device.find({ userId: user._id }).lean();

  const deviceSummaries = [];
  for (const dev of devices) {
    const ins = await computeInsights(dev._id, '7d', settings, { bypassCache: manual });
    deviceSummaries.push({
      name: dev.name,
      powerCutCount: ins.powerCutCount ?? 0,
      totalOnBatteryMin: ins.totalOnBatteryMin ?? 0,
      longestOnBatteryMin: ins.longestOnBatteryMin ?? 0,
      mt5UptimePct: ins.mt5UptimePct,
      agentAvailabilityPct: ins.agentAvailabilityPct,
      avgDischargeRatePctPerHour: ins.avgDischargeRatePctPerHour,
      peakWindow: _findPeakWindow(ins.outageHeatmap),
      batteryHealthStatus: ins.batteryHealth?.status ?? null,
    });
  }

  await sendWeeklyDigestEmail(user.email, user.name || '', {
    timeZone: settings.timeZone || 'UTC',
    devices: deviceSummaries,
  });

  if (!manual) {
    user.lastWeeklyDigestAt = new Date();
    await user.save();
  }

  logger.info({ userId: user._id, deviceCount: deviceSummaries.length, manual }, 'Weekly digest sent');
  return { sent: true, deviceCount: deviceSummaries.length };
}

/**
 * Single pass over opted-in users due for their weekly digest.
 */
export async function runWeeklyDigestCheck() {
  const cutoff = new Date(Date.now() - WEEK_MS);
  const users = await User.find({
    emailVerified: true,
    'settings.weeklyDigestEnabled': true,
    $or: [{ lastWeeklyDigestAt: null }, { lastWeeklyDigestAt: { $lt: cutoff } }],
  })
    .select({ _id: 1 })
    .lean();

  for (const u of users) {
    try {
      await sendDigestForUser(u._id, { manual: false });
    } catch (err) {
      logger.error({ err, userId: u._id }, 'Weekly digest send failed');
    }
  }
}

/**
 * Start the hourly weekly-digest scheduler.
 * @returns {NodeJS.Timeout}
 */
export function startWeeklyDigestJob() {
  const handle = setInterval(async () => {
    try {
      await runWeeklyDigestCheck();
    } catch (err) {
      logger.error({ err }, 'Weekly digest job error');
    }
  }, 3_600_000);

  logger.info('Weekly digest job started (1 h check interval)');
  return handle;
}

