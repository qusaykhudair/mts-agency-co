'use strict';
// Admin Email Center (/seller/emails):
// - Compose and send branded emails to platform users (filtered/selected by role or individual checkboxes)
//   and/or manually entered email addresses with strict validation.
// - Choose sender identity (Platform official email, current Admin's email, or Super Admin's email).
// - Configure automatic Admin & Super Admin event notification settings and view mail delivery logs.
const express = require('express');
const config = require('../config');
const { all } = require('../db');
const mail = require('../lib/mail');
const settings = require('../lib/settings');
const { adminRecipients, renderCustomMessage, plainArabic } = require('../lib/admin-notify');
const { ROLES } = require('../lib/format');
const { str, clean, cleanText, bool, isEmail, parseEmailList } = require('../lib/util');
const { requireAdmin } = require('../middleware');
const { limiter } = require('../lib/limits');

const router = express.Router();
const sendLimiter = limiter(30, 60, 'أرسلت الكثير من الدفعات البريدية في وقت قصير، انتظر قليلا ثم حاول مجددا');

const MAX_RECIPIENTS_PER_SEND = 500;

router.use('/emails', requireAdmin, (req, res, next) => {
  res.locals.nav = 'seller';
  res.locals.noindex = true;
  res.locals.active = 'admin-emails';
  next();
});

function senderOptions(reqUser) {
  const s = settings.getAll();
  const storeName = s.store_name || 'MTS Store';
  const envelopeEmail = config.mail.from || config.mail.smtp.user || 'غير مضبوط بعد';
  const platformReplyTo = s.support_email || config.admin.email || config.mail.from || '';
  const options = [
    {
      key: 'platform',
      label: `بريد المنصة الرسمي (${storeName})`,
      displayName: storeName,
      replyTo: platformReplyTo,
      envelope: envelopeEmail,
      desc: platformReplyTo
        ? `يظهر باسم «${storeName}» وتصل الردود إلى ${platformReplyTo}`
        : `يظهر باسم «${storeName}»`,
    },
    {
      key: 'admin',
      label: `بريد مدير النظام الحالي (${reqUser.name})`,
      displayName: `${reqUser.name} - ${storeName}`,
      replyTo: reqUser.email,
      envelope: envelopeEmail,
      desc: `يظهر باسمك وتصل ردود العملاء مباشرة إلى ${reqUser.email}`,
    },
  ];
  if (config.admin.email && config.admin.email.toLowerCase() !== String(reqUser.email || '').toLowerCase()) {
    options.push({
      key: 'super_admin',
      label: `بريد مسؤول النظام / السوبر آدمن (${config.admin.name})`,
      displayName: `${config.admin.name} - ${storeName}`,
      replyTo: config.admin.email,
      envelope: envelopeEmail,
      desc: `يظهر باسم مسؤول النظام وتصل الردود مباشرة إلى ${config.admin.email}`,
    });
  }
  return options;
}

function resolveSender(mode, reqUser) {
  const opts = senderOptions(reqUser);
  return opts.find((o) => o.key === mode) || opts[0];
}

function validateCta(ctaLabel, ctaUrl) {
  const label = clean(ctaLabel, 60);
  const rawUrl = clean(ctaUrl, 500);
  if (!rawUrl && !label) return { label: '', url: '', error: null };
  if (!rawUrl && label) return { label, url: '', error: 'أدخل رابط الزر أو امسح نص الزر' };
  let finalUrl = rawUrl;
  if (rawUrl.startsWith('/')) {
    if (/^\/\/|[\u0000-\u001F\\]/.test(rawUrl)) return { error: 'رابط الزر الداخلي غير صالح' };
    finalUrl = config.appUrl ? `${config.appUrl}${rawUrl}` : rawUrl;
  } else {
    try {
      const parsed = new URL(rawUrl);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname.includes('.')) {
        return { error: 'رابط الزر يجب أن يبدأ بـ https:// أو /' };
      }
      finalUrl = parsed.href;
    } catch {
      return { error: 'رابط الزر غير صالح، يجب أن يبدأ بـ https:// أو /' };
    }
  }
  return { label: label || 'عرض التفاصيل', url: finalUrl, error: null };
}

function personalize(text, recipient) {
  return String(text || '')
    .replace(/\{name\}/gi, recipient.name || 'عزيزي العميل')
    .replace(/\{email\}/gi, recipient.email || '');
}

router.get('/emails', async (req, res) => {
  const transport = mail.transportName();
  const users = all(
    `SELECT id, name, email, role, store_name, wa_e164, is_blocked, email_verified_at, created_at
     FROM users
     ORDER BY is_blocked ASC, CASE role WHEN 'admin' THEN 0 WHEN 'seller' THEN 1 WHEN 'provider' THEN 2 ELSE 3 END, id DESC`,
  );
  const roleCounts = { all: users.length, active: users.filter((u) => !u.is_blocked).length };
  for (const k of Object.keys(ROLES)) roleCounts[k] = users.filter((u) => u.role === k && !u.is_blocked).length;

  res.render('seller/emails', {
    pageTitle: 'إرسال رسائل بريد إلكتروني',
    users,
    roleCounts,
    senders: senderOptions(req.user),
    s: settings.getAll(),
    alertRecipients: adminRecipients(),
    mailInfo: {
      transport,
      configured: mail.isConfigured(),
      state: transport === 'off' ? 'off' : !['gmail', 'smtp'].includes(transport) ? 'local' : { ready: 'ready', failed: 'failed' }[mail.health.status] || 'checking',
      from: config.mail.from || config.mail.smtp.user || '',
      recent: mail.recent(30),
    },
    scripts: ['/static/js/admin-emails.js'],
  });
});

router.post('/emails/preview', (req, res) => {
  const b = req.body;
  const sender = resolveSender(str(b.sender_mode), req.user);
  const subject = clean(b.subject, 200) || 'عنوان الرسالة التجريبية';
  const heading = clean(b.heading, 200) || subject;
  const badge = clean(b.badge, 60);
  const message = cleanText(b.message, 10000) || 'هذا نص تجريبي لمعاينة شكل الرسالة كما ستصل إلى بريد المستلم.';
  const cta = validateCta(b.cta_label, b.cta_url);
  if (cta.error) return res.reply({ ok: false, errors: { cta_url: cta.error }, message: cta.error });

  const rendered = renderCustomMessage({
    subject,
    heading,
    badge,
    recipientName: 'أحمد محمد',
    message,
    ctaLabel: cta.label,
    ctaUrl: cta.url,
    footerNote: cleanText(b.footer_note, 500),
    senderSignature: sender.displayName,
    logoSrc: '/static/img/logo-wordmark.png',
  });
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(rendered.html);
  res.json({ ok: true, previewHtml: bodyMatch ? bodyMatch[1] : rendered.html });
});

router.post('/emails/send', sendLimiter, async (req, res) => {
  const b = req.body;
  const errors = {};

  const subject = clean(b.subject, 200).replace(/[\r\n]+/g, ' ').trim();
  if (subject.length < 2) errors.subject = 'اكتب عنوان الرسالة (حرفان على الأقل)';

  const heading = clean(b.heading, 200).replace(/[\r\n]+/g, ' ').trim();
  const badge = clean(b.badge, 60);
  const message = cleanText(b.message, 10000);
  if (message.length < 5) errors.message = 'اكتب نص الرسالة (5 أحرف على الأقل)';

  const footerNote = cleanText(b.footer_note, 500);
  const cta = validateCta(b.cta_label, b.cta_url);
  if (cta.error) errors.cta_url = cta.error;

  const manualParsed = parseEmailList(b.manual_emails);
  if (manualParsed.invalid.length) {
    errors.manual_emails = `يوجد بريد إلكتروني غير صالح: ${manualParsed.invalid.slice(0, 5).join('، ')}${manualParsed.invalid.length > 5 ? ` (+${manualParsed.invalid.length - 5} آخرين)` : ''}`;
  }

  // Gather selected platform users
  const rawIds = Array.isArray(b.user_ids) ? b.user_ids : b.user_ids ? [b.user_ids] : [];
  const selectedIds = [...new Set(rawIds.map((v) => Number.parseInt(String(v), 10)).filter((n) => Number.isInteger(n) && n > 0))];

  const recipientMap = new Map();
  if (selectedIds.length) {
    const placeholders = selectedIds.map(() => '?').join(',');
    const rows = all(`SELECT id, name, email, is_blocked FROM users WHERE id IN (${placeholders})`, ...selectedIds);
    for (const u of rows) {
      const lower = String(u.email || '').trim().toLowerCase();
      if (!isEmail(lower)) continue;
      if (u.is_blocked && !bool(b.include_blocked)) continue;
      recipientMap.set(lower, { email: lower, name: u.name, userId: u.id, source: 'platform' });
    }
  }

  if (manualParsed.valid.length) {
    const placeholders = manualParsed.valid.map(() => '?').join(',');
    const knownRows = manualParsed.valid.length
      ? all(`SELECT id, name, email FROM users WHERE lower(email) IN (${placeholders})`, ...manualParsed.valid)
      : [];
    const knownByEmail = new Map(knownRows.map((u) => [u.email.toLowerCase(), u]));
    for (const email of manualParsed.valid) {
      if (recipientMap.has(email)) continue;
      const match = knownByEmail.get(email);
      recipientMap.set(email, {
        email,
        name: match ? match.name : '',
        userId: match ? match.id : null,
        source: 'manual',
      });
    }
  }

  const recipients = Array.from(recipientMap.values());
  if (!recipients.length && !errors.manual_emails) {
    errors.recipients = 'اختر مستلما واحدا على الأقل من المنصة أو أضف بريدا إلكترونيا يدويا';
  } else if (recipients.length > MAX_RECIPIENTS_PER_SEND) {
    errors.recipients = `الحد الأقصى للإرسال في الدفعة الواحدة هو ${MAX_RECIPIENTS_PER_SEND} مستلم`;
  }

  if (Object.keys(errors).length) {
    return res.reply({ ok: false, errors, message: Object.values(errors)[0] });
  }

  await mail.settled();
  if (mail.transportName() === 'off') {
    return res.reply({
      ok: false,
      status: 422,
      message: 'خدمة إرسال البريد غير مضبوطة حاليا على الخادم. اضبط إعدادات البريد (Gmail API أو SMTP) أولا.',
    });
  }

  const sender = resolveSender(str(b.sender_mode), req.user);
  const fromOpt = { name: sender.displayName };
  const replyToOpt = sender.replyTo || undefined;

  let sentCount = 0;
  let failedCount = 0;
  const failedList = [];

  // Process sequentially in small batches to stay friendly to Gmail / SMTP rate limits.
  const BATCH_SIZE = 3;
  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const batch = recipients.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (r) => {
        const rendered = renderCustomMessage({
          subject: personalize(subject, r),
          heading: heading ? personalize(heading, r) : personalize(subject, r),
          badge,
          recipientName: r.name,
          message: personalize(message, r),
          ctaLabel: cta.label,
          ctaUrl: cta.url,
          footerNote,
          senderSignature: sender.displayName,
        });
        const result = await mail.send({
          to: r.email,
          from: fromOpt,
          replyTo: replyToOpt,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          attachments: rendered.attachments,
          kind: 'campaign',
          userId: r.userId || req.user.id,
        });
        return { email: r.email, result };
      }),
    );

    for (const item of results) {
      if (item.result.ok) {
        sentCount++;
      } else {
        failedCount++;
        if (failedList.length < 10) failedList.push({ email: item.email, error: item.result.error });
      }
    }
  }

  if (sentCount === 0) {
    return res.reply({
      ok: false,
      status: 502,
      message: `تعذر إرسال الرسائل (${plainArabic(failedList[0]?.error || 'خطأ في خادم البريد')})`,
      data: { total: recipients.length, sentCount, failedCount, failedList },
    });
  }

  const summaryMsg =
    failedCount > 0
      ? `تم إرسال الرسالة إلى ${sentCount} مستلم، وتعذر الإرسال إلى ${failedCount}`
      : `تم إرسال الرسالة بنجاح إلى ${sentCount} مستلم`;

  res.reply({
    ok: true,
    message: summaryMsg,
    reload: true,
    data: { total: recipients.length, sentCount, failedCount, failedList },
  });
});

router.post('/emails/alert-settings', (req, res) => {
  const b = req.body;
  const parsed = parseEmailList(b.admin_alert_emails);
  if (parsed.invalid.length) {
    return res.reply({
      ok: false,
      errors: { admin_alert_emails: `بريد إلكتروني غير صالح: ${parsed.invalid.slice(0, 4).join('، ')}` },
    });
  }
  settings.set({
    admin_email_notifications: bool(b.admin_email_notifications) ? '1' : '0',
    admin_alert_emails: parsed.valid.join('\n'),
  });
  res.reply({ ok: true, message: 'تم حفظ إعدادات إشعارات الإدارة البريدية', reload: true });
});

module.exports = router;
