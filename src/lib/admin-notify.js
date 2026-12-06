'use strict';
// Sends rich HTML + plain-text e-mail notifications to all active Admins and the Super Admin (ADMIN_EMAIL)
// whenever a meaningful event occurs on the platform, using the same visual identity as verify-code.ejs.
// Also compiles and renders the custom-message template used by the admin bulk-email section.
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const config = require('../config');
const { all } = require('../db');
const settings = require('./settings');
const mail = require('./mail');
const { getEmailTheme, plainArabic } = require('./email-theme');
const { fmtDateTime } = require('./format');
const { isEmail, parseEmailList, clean } = require('./util');

const LOGO_PATH = path.join(config.root, 'public', 'img', 'logo-wordmark.png');
const ADMIN_TEMPLATE_PATH = path.join(config.root, 'views', 'emails', 'admin-notification.ejs');
const CUSTOM_TEMPLATE_PATH = path.join(config.root, 'views', 'emails', 'custom-message.ejs');

let compiledAdmin = null;
let compiledCustom = null;

function adminTemplate() {
  if (!compiledAdmin) compiledAdmin = ejs.compile(fs.readFileSync(ADMIN_TEMPLATE_PATH, 'utf8'), { filename: ADMIN_TEMPLATE_PATH });
  return compiledAdmin;
}

function customTemplate() {
  if (!compiledCustom) compiledCustom = ejs.compile(fs.readFileSync(CUSTOM_TEMPLATE_PATH, 'utf8'), { filename: CUSTOM_TEMPLATE_PATH });
  return compiledCustom;
}

function absoluteUrl(relOrAbs, baseUrl) {
  if (!relOrAbs) return '';
  if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
  const origin = baseUrl || config.appUrl;
  if (!origin) return '';
  return `${origin}${relOrAbs.startsWith('/') ? '' : '/'}${relOrAbs}`;
}

/**
 * Returns deduplicated recipient list covering:
 *  - Super Admin configured via ADMIN_EMAIL
 *  - Every active (non-blocked) DB user with role = 'admin'
 *  - Extra alert e-mail addresses configured in dashboard settings
 */
function adminRecipients() {
  const map = new Map();
  const add = (email, meta) => {
    const cleanEmail = clean(email, 254).toLowerCase();
    if (!isEmail(cleanEmail)) return;
    const prev = map.get(cleanEmail) || {};
    map.set(cleanEmail, {
      email: cleanEmail,
      name: meta.name || prev.name || 'مدير النظام',
      userId: meta.userId || prev.userId || null,
      isSuperAdmin: Boolean(meta.isSuperAdmin || prev.isSuperAdmin),
    });
  };

  if (config.admin.email) {
    add(config.admin.email, { name: config.admin.name || 'مدير النظام', isSuperAdmin: true });
  }

  try {
    for (const u of all("SELECT id, name, email FROM users WHERE role = 'admin' AND is_blocked = 0")) {
      add(u.email, { name: u.name, userId: u.id, isSuperAdmin: u.email.toLowerCase() === config.admin.email });
    }
  } catch {
    // Database might not be migrated in isolated helper calls.
  }

  const extra = parseEmailList(settings.get('admin_alert_emails')).valid;
  for (const addr of extra) add(addr, { name: 'مسؤول الإدارة' });

  return Array.from(map.values());
}

function renderAdminNotification({
  title,
  preheader,
  badge,
  tone = 'brand',
  heading,
  intro,
  details = [],
  noteTitle = null,
  noteText = null,
  actionPath = '/seller',
  actionLabel = 'فتح في لوحة الإدارة',
  actor = null,
  logoSrc = 'cid:logo@mts',
  themeOverride = null,
} = {}) {
  const baseTheme = getEmailTheme();
  const theme = themeOverride ? { ...baseTheme, ...themeOverride } : baseTheme;
  const cleanDetails = (details || [])
    .filter((d) => d && d.label && d.value !== undefined && d.value !== null && String(d.value).trim() !== '')
    .map((d) => ({
      label: plainArabic(d.label),
      value: d.ltr ? String(d.value).trim() : plainArabic(d.value),
      ltr: Boolean(d.ltr),
      highlight: Boolean(d.highlight),
    }));

  if (actor && actor.name) {
    cleanDetails.push({
      label: 'منفذ العملية',
      value: actor.email ? `${actor.name} (${actor.email})` : actor.name,
    });
  }

  const data = {
    title: plainArabic(title || heading),
    preheader: plainArabic(preheader || intro || heading),
    badge: plainArabic(badge),
    tone,
    heading: plainArabic(heading),
    intro: plainArabic(intro),
    details: cleanDetails,
    noteTitle: plainArabic(noteTitle),
    noteText: plainArabic(noteText),
    actionUrl: absoluteUrl(actionPath, theme.websiteUrl),
    actionLabel: plainArabic(actionLabel),
    timestamp: fmtDateTime(new Date()),
    storeName: theme.brandName,
    storeAddress: theme.address,
    appUrl: theme.websiteUrl,
    waUrl: theme.waUrl,
    logoSrc,
    theme,
  };

  const html = adminTemplate()(data);
  const textLines = [
    data.heading,
    data.intro ? `\n${data.intro}` : '',
    data.details.length ? '\n' + data.details.map((d) => `- ${d.label}: ${d.value}`).join('\n') : '',
    data.noteText ? `\n${data.noteTitle ? data.noteTitle + ':\n' : ''}${data.noteText}` : '',
    data.actionUrl ? `\n${data.actionLabel}: ${data.actionUrl}` : '',
    data.timestamp ? `\nالوقت: ${data.timestamp}` : '',
    `\n${theme.brandName} - ${theme.address}`,
    theme.phoneDisplay ? `واتساب: ${theme.phoneDisplay}` : '',
    theme.contactEmail ? `البريد: ${theme.contactEmail}` : '',
  ].filter(Boolean);

  return {
    subject: plainArabic(`[${theme.storeName}] ${title || heading}`),
    html,
    text: textLines.join('\n'),
  };
}

/**
 * Fires an automated e-mail notification to the Super Admin and all Admins.
 * Side-effect only: errors are swallowed so callers never fail.
 */
function notifyAdmins(options) {
  try {
    if (settings.get('admin_email_notifications') === '0') return;
    const transport = mail.transportName();
    if (transport === 'off') return;
    if ((transport === 'gmail' || transport === 'smtp') && mail.health.status === 'failed') return;

    const list = adminRecipients();
    if (!list.length) return;

    const dispatch = () => {
      try {
        if ((transport === 'gmail' || transport === 'smtp') && !mail.isConfigured()) return;
        const rendered = renderAdminNotification(options);
        const attachments = [{ filename: 'mts.png', path: LOGO_PATH, cid: 'logo@mts' }];
        for (const r of list) {
          mail
            .send({
              to: r.email,
              subject: rendered.subject,
              text: rendered.text,
              html: rendered.html,
              attachments,
              kind: 'admin_alert',
              userId: r.userId,
            })
            .catch(() => {});
        }
      } catch (err) {
        console.error('[admin-notify] dispatch failed', err);
      }
    };

    if ((transport === 'gmail' || transport === 'smtp') && mail.health.status === 'unknown') {
      mail.settled().then(dispatch).catch(() => {});
      return;
    }

    dispatch();
  } catch (err) {
    console.error('[admin-notify] unexpected failure', err);
  }
}

function renderCustomMessage({
  subject,
  heading,
  badge = '',
  recipientName = '',
  message = '',
  ctaLabel = '',
  ctaUrl = '',
  footerNote = '',
  senderSignature = '',
  logoSrc = 'cid:logo@mts',
  themeOverride = null,
} = {}) {
  const baseTheme = getEmailTheme();
  const theme = themeOverride ? { ...baseTheme, ...themeOverride } : baseTheme;
  const paragraphs = String(message || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const data = {
    subject: plainArabic(subject),
    preheader: plainArabic(paragraphs[0] || heading || subject).slice(0, 140),
    badge: plainArabic(badge),
    heading: plainArabic(heading || subject),
    recipientName: plainArabic(recipientName),
    paragraphs,
    ctaLabel: plainArabic(ctaLabel),
    ctaUrl: ctaUrl ? (/^https?:\/\//i.test(ctaUrl) ? ctaUrl : absoluteUrl(ctaUrl, theme.websiteUrl) || ctaUrl) : '',
    footerNote: plainArabic(footerNote),
    senderSignature: plainArabic(senderSignature),
    storeName: theme.brandName,
    storeAddress: theme.address,
    appUrl: theme.websiteUrl,
    waUrl: theme.waUrl,
    logoSrc,
    theme,
  };

  const html = customTemplate()(data);
  const textParts = [
    data.recipientName ? `أهلا ${data.recipientName}،` : '',
    data.heading,
    '',
    ...paragraphs,
    data.ctaUrl && data.ctaLabel ? `\n${data.ctaLabel}: ${data.ctaUrl}` : '',
    data.footerNote ? `\n${data.footerNote}` : '',
    data.senderSignature || '',
    `\n${theme.brandName} - ${theme.address}`,
    theme.phoneDisplay ? `واتساب: ${theme.phoneDisplay}` : '',
    theme.contactEmail ? `البريد: ${theme.contactEmail}` : '',
  ].filter((v) => v !== null && v !== undefined && v !== '');

  return {
    subject: data.subject,
    html,
    text: textParts.join('\n'),
    attachments: [{ filename: 'mts.png', path: LOGO_PATH, cid: 'logo@mts' }],
  };
}

module.exports = { adminRecipients, notifyAdmins, renderAdminNotification, renderCustomMessage, plainArabic };
