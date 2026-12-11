/**
 * emailService.js — Transactional email via Brevo (formerly Sendinblue).
 *
 * Uses the Brevo SMTP API directly with Node's built-in fetch — no SDK needed.
 * Gracefully degrades when BREVO_API_KEY is not set (dev mode):
 * logs the email content to the console instead of sending it.
 *
 * Brevo API docs: https://developers.brevo.com/reference/sendtransacemail
 */

import config from '../config/index.js';
import { logger } from '../middleware/logger.js';

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

// ── Shared HTML shell ─────────────────────────────────────────────────────────

function _htmlShell(body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VoltWatch</title>
  <style>
    body { margin: 0; padding: 0; background: #0d1117; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #e6edf3; }
    .wrapper { max-width: 560px; margin: 40px auto; background: #161b22; border-radius: 12px; overflow: hidden; border: 1px solid #30363d; }
    .header { background: linear-gradient(135deg, #0b1120 0%, #15223d 100%); padding: 32px 40px; text-align: center; border-bottom: 1px solid #30363d; }
    .logo-wrap { display: inline-flex; align-items: center; justify-content: center; gap: 12px; }
    .logo-img { width: 44px; height: 44px; border-radius: 11px; vertical-align: middle; }
    .logo { font-size: 28px; font-weight: 800; color: #38bdf8; letter-spacing: -0.5px; vertical-align: middle; }
    .logo span { color: #34d399; }
    .tagline { color: #8b949e; font-size: 13px; margin-top: 8px; }
    .body { padding: 32px 40px; }
    .btn { display: inline-block; margin: 24px 0; padding: 14px 32px; background: linear-gradient(135deg, #2563eb, #10b981); color: #ffffff !important; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px; letter-spacing: 0.3px; }
    .divider { border: none; border-top: 1px solid #30363d; margin: 24px 0; }
    .small { color: #8b949e; font-size: 12px; line-height: 1.6; }
    .footer { padding: 20px 40px; background: #0d1117; text-align: center; color: #484f58; font-size: 12px; border-top: 1px solid #30363d; }
    p { line-height: 1.7; color: #c9d1d9; font-size: 14px; margin: 0 0 12px; }
    h2 { color: #e6edf3; font-size: 20px; font-weight: 700; margin: 0 0 16px; }
  </style>
</head>
<body>
  <div class="wrapper">
    <div class="header">
      <div class="logo-wrap">
        <img class="logo-img" src="${config.appUrl}/icons/icon-192.png?v=2" alt="VoltWatch logo" width="44" height="44" />
        <span class="logo">Volt<span>Watch</span></span>
      </div>
      <div class="tagline">Real-time battery monitor for your trading laptop</div>
    </div>
    <div class="body">${body}</div>
    <div class="footer">
      VoltWatch · <a href="${config.appUrl}" style="color:#58a6ff;text-decoration:none;">${config.appUrl.replace(/^https?:\/\//, '')}</a><br/>
      You received this email because an account was registered with this address.
    </div>
  </div>
</body>
</html>`;
}

// ── Brevo send helper ─────────────────────────────────────────────────────────

/**
 * Send a transactional email via Brevo's REST API.
 *
 * @param {{ to: string, subject: string, html: string }} opts
 */
async function _send({ to, subject, html }) {
  if (!config.brevoApiKey) {
    // Dev fallback — log to console so development works without credentials
    logger.info({ to, subject }, '[emailService] DEV MODE — email not sent (no BREVO_API_KEY)');
    logger.debug({ html }, '[emailService] email body (dev preview)');
    return;
  }

  const payload = {
    sender: {
      name:  config.fromName,
      email: config.fromEmail,
    },
    to: [{ email: to }],
    subject,
    htmlContent: html,
  };

  const res = await fetch(BREVO_API_URL, {
    method:  'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept':       'application/json',
      'api-key':      config.brevoApiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    let errBody = '';
    try { errBody = await res.text(); } catch { /* ignore */ }
    logger.error({ status: res.status, body: errBody, to, subject }, '[emailService] Brevo API error');
    throw new Error(`Brevo email delivery failed (HTTP ${res.status}): ${errBody}`);
  }

  logger.info({ to, subject }, '[emailService] Email sent via Brevo');
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Send the email verification email to a newly registered user.
 *
 * @param {string} toEmail
 * @param {string} name  Display name (can be empty string)
 * @param {string} verificationUrl  Full URL including the raw token
 */
export async function sendVerificationEmail(toEmail, name, verificationUrl) {
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const html = _htmlShell(`
    <h2>Verify your email address</h2>
    <p>${greeting}</p>
    <p>Thanks for creating a VoltWatch account! To start monitoring your battery, please verify your email address by clicking the button below.</p>
    <div style="text-align:center">
      <a class="btn" href="${verificationUrl}">Verify my email</a>
    </div>
    <hr class="divider" />
    <p class="small">This link expires in <strong>24 hours</strong>. If you didn't create a VoltWatch account, you can safely ignore this email.</p>
    <p class="small">Or copy and paste this URL into your browser:<br/><span style="color:#58a6ff;word-break:break-all">${verificationUrl}</span></p>
  `);

  await _send({
    to:      toEmail,
    subject: 'Verify your VoltWatch email address',
    html,
  });
}

/**
 * Send a welcome email after successful email verification.
 *
 * @param {string} toEmail
 * @param {string} name
 */
export async function sendWelcomeEmail(toEmail, name) {
  const greeting = name ? `Welcome aboard, ${name}! 🎉` : 'Welcome to VoltWatch! 🎉';
  const html = _htmlShell(`
    <h2>${greeting}</h2>
    <p>Your email has been verified and your account is ready to use.</p>
    <p>Here's how to get started in 3 minutes:</p>
    <ol style="color:#c9d1d9;font-size:14px;line-height:2;padding-left:20px">
      <li>Sign in to your dashboard</li>
      <li>Go to <strong>Devices</strong> → Add your laptop</li>
      <li>Install the Python agent on your laptop and paste the device token</li>
    </ol>
    <div style="text-align:center">
      <a class="btn" href="${config.appUrl}/app#/login">Open dashboard</a>
    </div>
    <hr class="divider" />
    <p class="small">Need help? Check the <a href="https://github.com/ShimboJr/VoltWatch/blob/main/docs/runbook.md" style="color:#58a6ff">runbook</a> for setup instructions.</p>
  `);

  await _send({
    to:      toEmail,
    subject: "Welcome to VoltWatch — you're all set!",
    html,
  });
}
