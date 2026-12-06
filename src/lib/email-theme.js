'use strict';
// Resolves the shared branding, palette, typography, and editable contact metadata used by every
// outgoing e-mail template (OTP verification, password reset, admin alerts, and bulk campaigns).
const config = require('../config');
const settings = require('./settings');
const { waLink, displayWhatsapp } = require('./phone');
const { color, clean } = require('./util');

const EMAIL_FONTS = {
  plex: {
    label: 'IBM Plex Sans Arabic (خط المنصة الرسمي)',
    stack: "'IBM Plex Sans Arabic', system-ui, -apple-system, 'Segoe UI', Tahoma, sans-serif",
    googleCss: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;600;700&display=swap',
  },
  cairo: {
    label: 'Cairo (كايرو)',
    stack: "'Cairo', 'IBM Plex Sans Arabic', Tahoma, Arial, sans-serif",
    googleCss: 'https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700&display=swap',
  },
  tajawal: {
    label: 'Tajawal (تجوّل)',
    stack: "'Tajawal', 'IBM Plex Sans Arabic', Tahoma, Arial, sans-serif",
    googleCss: 'https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700&display=swap',
  },
  tahoma: {
    label: 'Tahoma / Arial (خط نظام كلاسيكي)',
    stack: "Tahoma, 'Segoe UI', Arial, sans-serif",
    googleCss: '',
  },
};

function plainArabic(text) {
  return String(text || '')
    .replace(/[\u064B-\u0652]/g, '')
    .replace(/\s*—\s*/g, ' - ')
    .trim();
}

function resolveWebsiteUrl(customUrl) {
  const raw = clean(customUrl, 300);
  if (raw && /^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  return config.appUrl || '';
}

function getEmailTheme() {
  const s = settings.getAll();
  const storeName = plainArabic(s.store_name || 'MTS Store');
  const brandName = plainArabic(s.email_brand_name || storeName || 'MTS Agency');
  const tagline = plainArabic(s.email_brand_tagline || s.store_tagline || 'اشتراكات رقمية وخدمات تصميم وبرمجة');
  const websiteUrl = resolveWebsiteUrl(s.email_website_url);
  const phone = clean(s.email_phone, 40) || clean(s.whatsapp_number, 40) || '';
  const phoneDisplay = phone ? displayWhatsapp(phone) : '';
  const waUrl = phone ? waLink(phone) : '';
  const contactEmail = clean(s.email_contact_email, 254) || clean(s.support_email, 254) || '';
  const address = plainArabic(s.email_address || s.store_address || 'جسر السويس، القاهرة، مصر');
  const footerText = plainArabic(s.email_footer_text || `${s.footer_copyright || 'جميع الحقوق محفوظة'} - ${brandName}`);

  const fontKey = Object.hasOwn(EMAIL_FONTS, s.email_font) ? s.email_font : 'plex';
  const font = EMAIL_FONTS[fontKey];

  const primaryColor = color(s.email_primary_color, '#2f6bff');
  const headerBg = color(s.email_header_bg, '#0a1442');

  const showWebsite = s.email_show_website !== '0' && Boolean(websiteUrl);
  const showPhone = s.email_show_phone !== '0' && Boolean(phone);
  const showEmail = s.email_show_email !== '0' && Boolean(contactEmail);

  // Hosted webfont URLs (used alongside Google Fonts so email clients & previews render IBM Plex Sans Arabic).
  const fontFaceBase = websiteUrl || '';

  return {
    storeName,
    brandName,
    tagline,
    websiteUrl,
    phone,
    phoneDisplay,
    waUrl,
    contactEmail,
    address,
    footerText,
    verifyNote: plainArabic(s.email_verify_note || ''),
    primaryColor,
    headerBg,
    navyDark: '#070c1f',
    canvasBg: '#eef1f7',
    surfaceBg: '#ffffff',
    surfaceSubtle: '#f6f8fc',
    brandSoftBg: '#eef3ff',
    borderColor: '#e4e8f1',
    borderBrand: '#dce6ff',
    textPrimary: '#0b1230',
    textSecondary: '#4b5568',
    textMuted: '#646d82',
    fontKey,
    fontStack: font.stack,
    fontGoogleCss: font.googleCss,
    fontFaceBase,
    showWebsite,
    showPhone,
    showEmail,
  };
}

module.exports = { EMAIL_FONTS, getEmailTheme, plainArabic, resolveWebsiteUrl };
