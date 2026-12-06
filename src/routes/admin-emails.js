'use strict';
// Admin Email Center (/seller/emails):
// - Compose and send branded emails to platform users (filtered/selected by role or individual checkboxes)
//   and/or manually entered email addresses with strict validation.
// - Customise the shared e-mail template branding, colours, typography, phone, e-mail, website URL and footer
//   right from the dashboard (/seller/emails/template or ?tab=template) with live multi-template preview.
// - Configure automatic Admin & Super Admin event notification settings and view mail delivery logs.
const express = require('express');
const config = require('../config');
const { all } = require('../db');
const mail = require('../lib/mail');
const settings = require('../lib/settings');
const emailVerify = require('../lib/email-verify');
const { fromInternational, waLink, displayWhatsapp } = require('../lib/phone');
const { EMAIL_FONTS, getEmailTheme, plainArabic } = require('../lib/email-theme');
const { adminRecipients, notifyAdmins, renderAdminNotification, renderCustomMessage } = require('../lib/admin-notify');
const { ROLES } = require('../lib/format');
const { str, clean, cleanText, bool, isEmail, parseEmailList, pick } = require('../lib/util');
const { requireAdmin } = require('../middleware');
const { limiter } = require('../lib/limits');

const router = express.Router();
const sendLimiter = limiter(30, 60, 'أرسلت الكثير من الدفعات البريدية في وقت قصير، انتظر قليلا ثم حاول مجددا');

const MAX_RECIPIENTS_PER_SEND = 500;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

router.use('/emails', requireAdmin, (req, res, next) => {
  res.locals.nav = 'seller';
  res.locals.noindex = true;
  res.locals.active = 'admin-emails';
  next();
});

function senderOptions(reqUser) {
  const t = getEmailTheme();
  const storeName = t.storeName || 'MTS Store';
  const envelopeEmail = config.mail.from || config.mail.smtp.user || 'غير مضبوط بعد';
  const platformReplyTo = t.contactEmail || config.admin.email || config.mail.from || '';
  const options = [
    {
      key: 'platform',
      label: `بريد المنصة الرسمي (${t.brandName})`,
      displayName: t.brandName,
      replyTo: platformReplyTo,
      envelope: envelopeEmail,
      desc: platformReplyTo
        ? `يظهر باسم «${t.brandName}» وتصل الردود إلى ${platformReplyTo}`
        : `يظهر باسم «${t.brandName}»`,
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
    const site = getEmailTheme().websiteUrl || config.appUrl;
    finalUrl = site ? `${site}${rawUrl}` : rawUrl;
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

function parseTemplateInput(b) {
  const errors = {};
  const s = settings.getAll();

  const brandName = clean(b.email_brand_name, 80);
  const tagline = clean(b.email_brand_tagline, 120);

  const rawWebsite = clean(b.email_website_url, 300);
  let websiteUrl = '';
  if (rawWebsite) {
    try {
      const u = new URL(/^https?:\/\//i.test(rawWebsite) ? rawWebsite : `https://${rawWebsite}`);
      if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.')) {
        errors.email_website_url = 'أدخل رابط موقع صحيحا مثل https://mtsagency.co';
      } else {
        websiteUrl = u.href.replace(/\/+$/, '');
      }
    } catch {
      errors.email_website_url = 'أدخل رابط موقع صحيحا مثل https://mtsagency.co';
    }
  }

  const rawPhone = clean(b.email_phone, 40);
  let emailPhone = '';
  if (rawPhone) {
    const wa = fromInternational(rawPhone);
    if (wa.error) errors.email_phone = 'اكتب رقم الهاتف / الواتساب بالصيغة الدولية مثل +201093525956';
    else emailPhone = wa.e164;
  }

  const contactEmail = clean(b.email_contact_email, 254).toLowerCase();
  if (contactEmail && !isEmail(contactEmail)) {
    errors.email_contact_email = 'أدخل بريدا إلكترونيا صحيحا للتواصل';
  }

  const address = clean(b.email_address, 150);
  const footerText = clean(b.email_footer_text, 200);
  const verifyNote = cleanText(b.email_verify_note, 500);

  const rawPrimary = clean(b.email_primary_color, 16) || s.email_primary_color || '#2f6bff';
  if (!HEX_COLOR_RE.test(rawPrimary)) errors.email_primary_color = 'أدخل كود لون HEX صحيح مثل #2f6bff';

  const rawHeaderBg = clean(b.email_header_bg, 16) || s.email_header_bg || '#0a1442';
  if (!HEX_COLOR_RE.test(rawHeaderBg)) errors.email_header_bg = 'أدخل كود لون HEX صحيح مثل #0a1442';

  const fontKey = pick(EMAIL_FONTS, b.email_font) || 'plex';

  const values = {
    email_brand_name: brandName,
    email_brand_tagline: tagline,
    email_website_url: websiteUrl,
    email_phone: emailPhone,
    email_contact_email: contactEmail,
    email_address: address,
    email_footer_text: footerText,
    email_verify_note: verifyNote,
    email_primary_color: rawPrimary.toLowerCase(),
    email_header_bg: rawHeaderBg.toLowerCase(),
    email_font: fontKey,
    email_show_phone: bool(b.email_show_phone) ? '1' : '0',
    email_show_email: bool(b.email_show_email) ? '1' : '0',
    email_show_website: bool(b.email_show_website) ? '1' : '0',
  };

  return { values, errors };
}

function buildThemeOverride(v) {
  const s = settings.getAll();
  const brandName = plainArabic(v.email_brand_name || s.store_name || 'MTS Agency');
  const tagline = plainArabic(v.email_brand_tagline || s.store_tagline || '');
  const websiteUrl = v.email_website_url || config.appUrl || '';
  const phone = v.email_phone || s.whatsapp_number || '';
  const contactEmail = v.email_contact_email || s.support_email || '';
  const address = plainArabic(v.email_address || s.store_address || 'جسر السويس، القاهرة، مصر');
  const footerText = plainArabic(v.email_footer_text || `${s.footer_copyright || 'جميع الحقوق محفوظة'} - ${brandName}`);
  const font = EMAIL_FONTS[v.email_font] || EMAIL_FONTS.plex;

  return {
    brandName,
    tagline,
    websiteUrl,
    phone,
    phoneDisplay: phone ? displayWhatsapp(phone) : '',
    waUrl: phone ? waLink(phone) : '',
    contactEmail,
    address,
    footerText,
    verifyNote: plainArabic(v.email_verify_note || ''),
    primaryColor: HEX_COLOR_RE.test(v.email_primary_color) ? v.email_primary_color : '#2f6bff',
    headerBg: HEX_COLOR_RE.test(v.email_header_bg) ? v.email_header_bg : '#0a1442',
    fontKey: v.email_font,
    fontStack: font.stack,
    fontGoogleCss: font.googleCss,
    showWebsite: v.email_show_website !== '0' && Boolean(websiteUrl),
    showPhone: v.email_show_phone !== '0' && Boolean(phone),
    showEmail: v.email_show_email !== '0' && Boolean(contactEmail),
  };
}

function renderEmailCenter(req, res, tab = 'compose') {
  const transport = mail.transportName();
  const users = all(
    `SELECT id, name, email, role, store_name, wa_e164, is_blocked, email_verified_at, created_at
     FROM users
     ORDER BY is_blocked ASC, CASE role WHEN 'admin' THEN 0 WHEN 'seller' THEN 1 WHEN 'provider' THEN 2 ELSE 3 END, id DESC`,
  );
  const roleCounts = { all: users.length, active: users.filter((u) => !u.is_blocked).length };
  for (const k of Object.keys(ROLES)) roleCounts[k] = users.filter((u) => u.role === k && !u.is_blocked).length;

  res.render('seller/emails', {
    pageTitle: tab === 'template' ? 'تخصيص قالب البريد الإلكتروني' : 'إرسال رسائل بريد إلكتروني',
    tab,
    users,
    roleCounts,
    senders: senderOptions(req.user),
    s: settings.getAll(),
    emailTheme: getEmailTheme(),
    emailFonts: EMAIL_FONTS,
    appUrl: config.appUrl,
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
}

router.get('/emails', (req, res) => {
  const tab = req.query.tab === 'template' ? 'template' : 'compose';
  renderEmailCenter(req, res, tab);
});

router.get('/emails/template', (req, res) => {
  renderEmailCenter(req, res, 'template');
});

router.post('/emails/template', (req, res) => {
  const { values, errors } = parseTemplateInput(req.body);
  if (Object.keys(errors).length) {
    return res.reply({ ok: false, errors, message: Object.values(errors)[0] });
  }
  settings.set(values);
  notifyAdmins({
    title: 'تحديث تصميم وبيانات قالب البريد الإلكتروني',
    badge: 'قالب البريد',
    tone: 'info',
    heading: 'تم تحديث إعدادات وتصميم قالب البريد الإلكتروني',
    intro: `قام ${req.user.name} بتعديل بيانات وهوية قالب البريد الإلكتروني للمنصة.`,
    details: [
      { label: 'اسم العلامة في البريد', value: values.email_brand_name || settings.get('store_name'), highlight: true },
      values.email_phone ? { label: 'رقم الهاتف / الواتساب', value: values.email_phone, ltr: true } : null,
      values.email_contact_email ? { label: 'بريد التواصل', value: values.email_contact_email, ltr: true } : null,
      values.email_website_url ? { label: 'رابط الموقع', value: values.email_website_url, ltr: true } : null,
      { label: 'الخط المستخدم', value: (EMAIL_FONTS[values.email_font] && EMAIL_FONTS[values.email_font].label) || values.email_font },
    ],
    actor: req.user,
    actionPath: '/seller/emails/template',
    actionLabel: 'فتح تخصيص القالب',
  });
  res.reply({ ok: true, message: 'تم حفظ تصميم وبيانات قالب البريد الإلكتروني بنجاح', reload: true });
});

router.post('/emails/template/preview', async (req, res) => {
  const b = req.body;
  const { values, errors } = parseTemplateInput(b);
  if (Object.keys(errors).length) {
    return res.reply({ ok: false, errors, message: Object.values(errors)[0] });
  }
  const themeOverride = buildThemeOverride(values);
  const kind = str(b.preview_kind) || 'custom';
  let fullHtml = '';

  if (kind === 'verify') {
    const msg = await emailVerify.message(
      { name: 'سارة أحمد', email: 'sara@example.com' },
      '482915',
      { logoSrc: '/static/img/logo-wordmark.png', themeOverride },
    );
    fullHtml = msg.html;
  } else if (kind === 'admin_alert') {
    const rendered = renderAdminNotification({
      title: 'طلب شراء جديد MTS-10248 - 636 ج.م',
      badge: 'طلب جديد',
      tone: 'warning',
      heading: 'تم إنشاء طلب شراء جديد (MTS-10248)',
      intro: 'طلب العميل أحمد علي اشتراك ChatGPT Plus وأرفق إيصال الدفع عبر انستا باي.',
      details: [
        { label: 'رقم الطلب', value: 'MTS-10248', ltr: true, highlight: true },
        { label: 'المنتج', value: 'ChatGPT Plus - اشتراك شهر' },
        { label: 'المبلغ المطلوب', value: '636 ج.م', ltr: true, highlight: true },
        { label: 'العميل', value: 'أحمد علي (ahmed@example.com)' },
      ],
      noteTitle: 'ملاحظة العميل',
      noteText: 'أرجو التفعيل على نفس بريدي المسجل.',
      logoSrc: '/static/img/logo-wordmark.png',
      themeOverride,
    });
    fullHtml = rendered.html;
  } else {
    const rendered = renderCustomMessage({
      subject: `مرحبا بكم في ${themeOverride.brandName}`,
      heading: 'تحديث وعروض جديدة لعملائنا الكرام',
      badge: 'رسالة رسمية',
      recipientName: 'محمد خالد',
      message: 'يسعدنا إبلاغكم بإطلاق التحديث الجديد للمنصة مع دعم كامل لوسائل الدفع المصرية والعالمية.\n\nيمكنكم تصفح الباقات والعروض المتاحة الآن مباشرة عبر متجرنا.',
      ctaLabel: 'تصفح المتجر الآن',
      ctaUrl: themeOverride.websiteUrl || 'https://mtsagency.co/store',
      senderSignature: themeOverride.brandName,
      logoSrc: '/static/img/logo-wordmark.png',
      themeOverride,
    });
    fullHtml = rendered.html;
  }

  const styleMatch = /<style[^>]*>([\s\S]*?)<\/style>/i.exec(fullHtml);
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(fullHtml);
  const styleBlock = styleMatch ? `<style>${styleMatch[1].replace(/\bbody\b/g, '.tpl-preview-wrap')}</style>` : '';
  res.json({ ok: true, previewHtml: `${styleBlock}<div class="tpl-preview-wrap">${bodyMatch ? bodyMatch[1] : fullHtml}</div>` });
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
  const styleMatch = /<style[^>]*>([\s\S]*?)<\/style>/i.exec(rendered.html);
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(rendered.html);
  const styleBlock = styleMatch ? `<style>${styleMatch[1].replace(/\bbody\b/g, '.tpl-preview-wrap')}</style>` : '';
  res.json({ ok: true, previewHtml: `${styleBlock}<div class="tpl-preview-wrap">${bodyMatch ? bodyMatch[1] : rendered.html}</div>` });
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
