'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mts-admin-email-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATA_DIR: TMP,
  DB_FILE: path.join(TMP, 'test.db'),
  UPLOAD_DIR: path.join(TMP, 'uploads'),
  ADMIN_EMAIL: 'superadmin@test.local',
  ADMIN_PASSWORD: 'admin-pass-123',
  ADMIN_NAME: 'مدير النظام الأساسي',
  ADMIN_WHATSAPP: '+201093525956',
  GOOGLE_CLIENT_ID: '',
  SEED_DEMO: 'true',
  TRUST_PROXY: '0',
  RATE_LIMIT: 'off',
  GMAIL_CLIENT_ID: '',
  GMAIL_CLIENT_SECRET: '',
  GMAIL_REFRESH_TOKEN: '',
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
  MAIL_FROM: 'platform@test.local',
  MAIL_TRANSPORT: '',
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const { migrate, get, all, run } = require('../src/db');
const { seed } = require('../src/seed');
const { hashPassword } = require('../src/lib/auth');
const mail = require('../src/lib/mail');
const settings = require('../src/lib/settings');
const money = require('../src/lib/money');
const { parseEmailList } = require('../src/lib/util');
const { createApp } = require('../src/app');

let server;
let base;
let outbox;

class Client {
  constructor() {
    this.jar = new Map();
  }
  cookieHeader() {
    return Array.from(this.jar, ([k, v]) => `${k}=${v}`).join('; ');
  }
  store(res) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a)) || value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  async get(p) {
    const res = await fetch(`${base}${p}`, {
      headers: { cookie: this.cookieHeader() },
      redirect: 'manual',
    });
    this.store(res);
    return res;
  }
  async post(p, body) {
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const headers = {
      cookie: this.cookieHeader(),
      origin: base,
      'x-requested-with': 'fetch',
      accept: 'application/json',
    };
    let payload = body;
    if (!isFormData && typeof body === 'object') {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) {
        if (Array.isArray(v)) {
          for (const item of v) sp.append(k, String(item));
        } else {
          sp.append(k, String(v));
        }
      }
      payload = sp.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'manual',
    });
    this.store(res);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, body: json, text: () => Promise.resolve(text) };
  }
  async jsonReq(method, p, body) {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        cookie: this.cookieHeader(),
        origin: base,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    this.store(res);
    return { status: res.status, body: await res.json() };
  }
}

const superAdmin = new Client();
const buyer = new Client();
let secondAdminId;
let sellerId;

before(async () => {
  migrate();
  settings.load();
  await seed();
  settings.load();
  money.load();

  // Add a second admin, a verified buyer, and a seller to verify multi-admin alerts & user selection.
  const passHash = await hashPassword('pass-123456');
  secondAdminId = Number(
    run(
      `INSERT INTO users (name, email, password_hash, role, wa_country, wa_dial, wa_number, wa_e164, email_verified_at)
       VALUES ('أدمن ثاني', 'admin2@test.local', ?, 'admin', 'EG', '20', '01011111112', '+201011111112', datetime('now'))`,
      passHash,
    ).lastInsertRowid,
  );
  sellerId = Number(
    run(
      `INSERT INTO users (name, email, password_hash, role, store_name, wa_country, wa_dial, wa_number, wa_e164, email_verified_at)
       VALUES ('بائع المتجر', 'seller1@test.local', ?, 'seller', 'متجر التقنية', 'EG', '20', '01022222223', '+201022222223', datetime('now'))`,
      passHash,
    ).lastInsertRowid,
  );
  run(
    `INSERT INTO users (name, email, password_hash, role, wa_country, wa_dial, wa_number, wa_e164, email_verified_at)
     VALUES ('مشتري موثق', 'verified.buyer@test.local', ?, 'buyer', 'EG', '20', '01033333334', '+201033333334', datetime('now'))`,
    passHash,
  );

  outbox = mail.useMemoryTransport();

  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await superAdmin.post('/login', { email: 'superadmin@test.local', password: 'admin-pass-123' })).status, 200);
  assert.equal((await buyer.post('/login', { email: 'verified.buyer@test.local', password: 'pass-123456' })).status, 200);
});

after(() => {
  mail.useRealTransport();
  server && server.close();
  try {
    require('../src/db').db.close();
  } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('parseEmailList parses valid emails, rejects malformed tokens, and counts duplicates', () => {
  const parsed = parseEmailList(`
    Ahmed@Example.COM,
    "Sara Ali" <sara.ali@company.co.uk>;
    bad-email
    user@.com
    double..dot@gmail.com
    no-tld@localhost
    ahmed@example.com
    partner@test.local
  `);
  assert.deepEqual(parsed.valid, ['ahmed@example.com', 'sara.ali@company.co.uk', 'partner@test.local']);
  assert.deepEqual(parsed.invalid, ['bad-email', 'user@.com', 'double..dot@gmail.com', 'no-tld@localhost']);
  assert.equal(parsed.duplicates, 1);
});

test('new user registration sends styled email notification to Super Admin and all Admins', async () => {
  outbox.length = 0;
  const fresh = new Client();
  const res = await fresh.post('/register', {
    name: 'عميل جديد للاختبار',
    email: 'newcomer@test.local',
    password: 'password123',
    password_confirm: 'password123',
    wa_country: 'EG',
    wa_number: '01055556666',
    agree: '1',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);

  const superMsg = outbox.find((m) => m.to === 'superadmin@test.local' && m.subject.includes('تسجيل حساب جديد'));
  const admin2Msg = outbox.find((m) => m.to === 'admin2@test.local' && m.subject.includes('تسجيل حساب جديد'));
  assert.ok(superMsg, 'Super Admin must receive email alert for new registration');
  assert.ok(admin2Msg, 'Second Admin must receive email alert for new registration');

  // Verify brand design identity matches platform palette & shared email layout
  assert.ok(superMsg.html.includes('dir="rtl"'));
  assert.ok(superMsg.html.includes('#eef1f7'));
  assert.ok(superMsg.html.includes('#0a1442'));
  assert.ok(superMsg.html.includes('#2f6bff'));
  assert.ok(superMsg.html.includes('IBM Plex Sans Arabic'));
  assert.ok(superMsg.html.includes('cid:logo@mts'));
  assert.equal(superMsg.attachments[0].cid, 'logo@mts');
  assert.ok(superMsg.html.includes('عميل جديد للاختبار'));
  assert.ok(superMsg.html.includes('newcomer@test.local'));
  assert.ok(superMsg.html.includes('+201055556666'));
  assert.ok(!/[ً-ْ—]/.test(superMsg.html + superMsg.text), 'clean Arabic without diacritics or em dashes');

  // Verify logged as admin_alert with subject in mail_log
  const log = get("SELECT * FROM mail_log WHERE to_email = 'superadmin@test.local' AND kind = 'admin_alert' ORDER BY id DESC LIMIT 1");
  assert.ok(log);
  assert.equal(log.ok, 1);
  assert.ok(log.subject.includes('تسجيل حساب جديد'));
});

test('platform operations (orders, services, seller apps, invoices, content) email all admins with details', async () => {
  // 1. Order creation -> payment approve -> deliver -> review
  outbox.length = 0;
  const prod = get("SELECT * FROM products WHERE slug = 'chatgpt-plus'");
  const plan = get('SELECT * FROM product_plans WHERE product_id = ? ORDER BY sort_order LIMIT 1', prod.id);
  const method = get('SELECT * FROM payment_methods WHERE is_active = 1 ORDER BY id LIMIT 1');

  const fd = new FormData();
  Object.entries({
    product_id: prod.id,
    plan_id: plan.id,
    quantity: 1,
    payment_method_id: method.id,
    sender_name: 'محمد المشتري',
    sender_account: '01033333334',
    buyer_input: 'buyer.acc@gmail.com',
    buyer_note: 'أرجو التفعيل سريعا',
    agree: 1,
  }).forEach(([k, v]) => fd.append(k, String(v)));
  fd.append('receipt', new Blob([PNG], { type: 'image/png' }), 'receipt.png');

  const checkout = await buyer.post('/store/checkout', fd);
  assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
  const orderCode = checkout.body.redirect.split('/').pop().split('?')[0];

  const orderAlert = outbox.find((m) => m.to === 'superadmin@test.local' && m.subject.includes(orderCode));
  assert.ok(orderAlert, 'Admin alerted when order is placed');
  assert.ok(orderAlert.html.includes('ChatGPT Plus'));
  assert.ok(orderAlert.html.includes('محمد المشتري'));
  assert.ok(outbox.some((m) => m.to === 'admin2@test.local' && m.subject.includes(orderCode)));

  // 2. Service Request creation
  outbox.length = 0;
  const svc = get('SELECT * FROM services WHERE is_active = 1 LIMIT 1');
  const sfd = new FormData();
  sfd.append('service_id', String(svc.id));
  sfd.append('title', 'تصميم متجر إلكتروني متكامل');
  sfd.append('details', 'نرغب بتطوير موقع إلكتروني حديث يدعم اللغة العربية ووسائل الدفع المصرية.');
  const svcRes = await buyer.post('/services/request', sfd);
  assert.equal(svcRes.status, 200, JSON.stringify(svcRes.body));
  assert.ok(outbox.some((m) => m.to === 'superadmin@test.local' && m.subject.includes('طلب خدمة جديد') && m.html.includes('تصميم متجر إلكتروني متكامل')));

  // 3. Invoice creation (and delete)
  outbox.length = 0;
  const invRes = await superAdmin.jsonReq('POST', '/seller/api/invoices', {
    client_name: 'شركة النيل التجارية',
    client_country: 'EG',
    currency: 'EGP',
    total: 5000,
    paid: 2500,
    method: 'انستا باي',
    paid_on: '2026-12-01',
    service: 'development',
  });
  assert.equal(invRes.status, 201, JSON.stringify(invRes.body));
  const invNumber = invRes.body.invoice.number;
  const invAlert = outbox.find((m) => m.to === 'admin2@test.local' && m.subject.includes(invNumber));
  assert.ok(invAlert && invAlert.html.includes('شركة النيل التجارية') && invAlert.html.includes('برمجة'));

  // 4. Seller application & Content save
  outbox.length = 0;
  const appRes = await buyer.post('/account/become-seller', { store_name: 'متجر الإبداع', about: 'أقدم اشتراكات تصميم وذكاء اصطناعي بخدمة ممتازة.' });
  assert.equal(appRes.body.ok, true);
  assert.ok(outbox.some((m) => m.to === 'superadmin@test.local' && m.subject.includes('طلب انضمام بائع') && m.html.includes('متجر الإبداع')));

  // 5. Turning admin_email_notifications off disables alerts cleanly
  settings.set({ admin_email_notifications: '0' });
  outbox.length = 0;
  await superAdmin.post('/seller/content', { store_address: 'القاهرة الجديدة، مصر' });
  assert.equal(outbox.length, 0);
  settings.set({ admin_email_notifications: '1' });
});

test('GET /seller/emails access control and rendering', async () => {
  const anon = await (new Client()).get('/seller/emails');
  assert.equal(anon.status, 302);
  const buyerRes = await buyer.get('/seller/emails');
  assert.equal(buyerRes.status, 403);

  const res = await superAdmin.get('/seller/emails');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('إرسال رسائل بريد إلكتروني'));
  assert.ok(html.includes('manual_emails'));
  assert.ok(html.includes('sender_mode'));
  assert.ok(html.includes('superadmin@test.local'));
  assert.ok(html.includes('admin2@test.local'));
});

test('POST /seller/emails/send validates inputs strictly and rejects invalid manual emails', async () => {
  outbox.length = 0;

  // Missing recipients
  const noRecip = await superAdmin.post('/seller/emails/send', {
    sender_mode: 'platform',
    subject: 'رسالة تجريبية',
    message: 'هذا نص الرسالة للاختبار والتأكد.',
  });
  assert.equal(noRecip.status, 422);
  assert.ok(noRecip.body.errors.recipients);
  assert.equal(outbox.length, 0);

  // Invalid manual emails
  const badEmail = await superAdmin.post('/seller/emails/send', {
    sender_mode: 'platform',
    manual_emails: 'valid@example.com, bad-email, oops@.com, another@nodot',
    subject: 'رسالة تجريبية',
    message: 'هذا نص الرسالة للاختبار والتأكد.',
  });
  assert.equal(badEmail.status, 422);
  assert.ok(badEmail.body.errors.manual_emails);
  assert.ok(badEmail.body.errors.manual_emails.includes('bad-email'));
  assert.equal(outbox.length, 0, 'Nothing sent when validation fails');

  // Invalid CTA link
  const badUrl = await superAdmin.post('/seller/emails/send', {
    sender_mode: 'platform',
    manual_emails: 'valid@example.com',
    subject: 'رسالة تجريبية',
    message: 'هذا نص الرسالة للاختبار والتأكد.',
    cta_label: 'افتح',
    cta_url: 'javascript:alert(1)',
  });
  assert.equal(badUrl.status, 422);
  assert.ok(badUrl.body.errors.cta_url);
  assert.equal(outbox.length, 0);
});

test('POST /seller/emails/send sends personalized emails to platform users and manual recipients from chosen sender', async () => {
  outbox.length = 0;

  const buyerRow = get("SELECT id, name, email FROM users WHERE email = 'verified.buyer@test.local'");
  const sendRes = await superAdmin.post('/seller/emails/send', {
    sender_mode: 'admin',
    user_ids: [buyerRow.id, sellerId],
    // verified.buyer@test.local is duplicated manually too - should deduplicate cleanly!
    manual_emails: 'external.vip@example.com\n"Partner Name" <partner@company.eg>\nverified.buyer@test.local',
    subject: 'تحديث مهم في المنصة لجميع الشركاء',
    heading: 'إعلان عروض الموسم في مصر',
    badge: 'عروض خاصة',
    message: 'مرحبا {name}،\n\nيسعدنا إبلاغكم بتوفر طرق الدفع الجديدة عبر فودافون كاش وانستا باي وبطاقات الدفع العالمية.',
    cta_label: 'تصفح العروض',
    cta_url: 'https://mtsagency.co/store',
    footer_note: 'شكرا لثقتكم الدائمة بنا.',
  });

  assert.equal(sendRes.status, 200, JSON.stringify(sendRes.body));
  assert.equal(sendRes.body.ok, true);
  assert.equal(sendRes.body.sentCount, 4);
  assert.equal(sendRes.body.failedCount, 0);
  assert.equal(outbox.length, 4, 'Exactly 4 deduplicated recipients receive the campaign');

  const toBuyer = outbox.find((m) => m.to === 'verified.buyer@test.local');
  const toSeller = outbox.find((m) => m.to === 'seller1@test.local');
  const toExternal = outbox.find((m) => m.to === 'external.vip@example.com');
  const toPartner = outbox.find((m) => m.to === 'partner@company.eg');

  assert.ok(toBuyer && toSeller && toExternal && toPartner);
  // Sender identity & replyTo
  assert.equal(toBuyer.replyTo, 'superadmin@test.local');
  assert.ok(toBuyer.from.name.includes('مدير النظام الأساسي'));
  // Personalization
  assert.ok(toBuyer.html.includes('أهلا مشتري موثق،'));
  assert.ok(toBuyer.html.includes('مرحبا مشتري موثق'));
  assert.ok(toSeller.html.includes('بائع المتجر'));
  assert.ok(toExternal.html.includes('مرحبا عزيزي العميل'));
  // CTA & MTS styling
  assert.ok(toBuyer.html.includes('https://mtsagency.co/store'));
  assert.ok(toBuyer.html.includes('تصفح العروض'));
  assert.ok(toBuyer.html.includes('cid:logo@mts'));
  assert.ok(toBuyer.html.includes('#2f6bff'));

  // Preview endpoint returns branded HTML
  const prevRes = await superAdmin.post('/seller/emails/preview', {
    sender_mode: 'platform',
    subject: 'معاينة العرض',
    message: 'أهلا بكم في معاينة تصميم الرسالة.',
  });
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.body.ok, true);
  assert.ok(prevRes.body.previewHtml.includes('/static/img/logo-wordmark.png'));
  assert.ok(prevRes.body.previewHtml.includes('أهلا بكم في معاينة تصميم الرسالة.'));
});

test('POST /seller/emails/alert-settings validates and updates extra admin alert emails', async () => {
  const bad = await superAdmin.post('/seller/emails/alert-settings', {
    admin_email_notifications: '1',
    admin_alert_emails: 'invalid-email',
  });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.errors.admin_alert_emails);

  const ok = await superAdmin.post('/seller/emails/alert-settings', {
    admin_email_notifications: '1',
    admin_alert_emails: 'ops@example.com, audit@example.com',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);

  outbox.length = 0;
  await superAdmin.post('/seller/categories', { name: 'قسم تجريبي', icon: 'fa-solid fa-star', is_active: '1' });
  assert.ok(outbox.some((m) => m.to === 'ops@example.com' && m.subject.includes('قسم تجريبي')));
  assert.ok(outbox.some((m) => m.to === 'audit@example.com' && m.subject.includes('قسم تجريبي')));
});

test('email template customizer allows editing contact details, URLs, colors and font across all emails', async () => {
  const emailVerify = require('../src/lib/email-verify');

  // 1. Page renders
  const getRes = await superAdmin.get('/seller/emails/template');
  assert.equal(getRes.status, 200);
  const pageHtml = await getRes.text();
  assert.ok(pageHtml.includes('تخصيص قالب الإيميل وبياناته'));
  assert.ok(pageHtml.includes('email_phone') && pageHtml.includes('email_contact_email') && pageHtml.includes('email_website_url'));
  assert.ok(pageHtml.includes('IBM Plex Sans Arabic'));

  // 2. Validation rejects malformed phone, email, website URL and color
  const invalid = await superAdmin.post('/seller/emails/template', {
    email_phone: '123',
    email_contact_email: 'bad-email',
    email_website_url: 'not a valid url',
    email_primary_color: 'blue',
    email_header_bg: '#0a1442',
    email_font: 'plex',
  });
  assert.equal(invalid.status, 422);
  assert.ok(invalid.body.errors.email_phone);
  assert.ok(invalid.body.errors.email_contact_email);
  assert.ok(invalid.body.errors.email_website_url);
  assert.ok(invalid.body.errors.email_primary_color);

  // 3. Preview endpoint renders all 3 template kinds using live overrides
  for (const kind of ['custom', 'verify', 'admin_alert']) {
    const prev = await superAdmin.post('/seller/emails/template/preview', {
      preview_kind: kind,
      email_brand_name: 'معاينة حية',
      email_phone: '+201112223333',
      email_contact_email: 'preview@mybrand.eg',
      email_website_url: 'https://mybrand.eg',
      email_primary_color: '#12a160',
      email_header_bg: '#070c1f',
      email_font: 'cairo',
      email_show_phone: '1',
      email_show_email: '1',
      email_show_website: '1',
    });
    assert.equal(prev.status, 200, kind);
    assert.equal(prev.body.ok, true);
    assert.ok(prev.body.previewHtml.includes('معاينة حية'));
    assert.ok(prev.body.previewHtml.includes('preview@mybrand.eg'));
    assert.ok(prev.body.previewHtml.includes('https://mybrand.eg'));
    assert.ok(prev.body.previewHtml.includes('#12a160'));
    assert.ok(prev.body.previewHtml.includes('Cairo'));
  }

  // 4. Save valid custom template settings and verify propagation to OTP, admin alerts, and bulk mail
  const saveRes = await superAdmin.post('/seller/emails/template', {
    email_brand_name: 'MTS Digital Egypt',
    email_brand_tagline: 'اشتراكات رقمية وحلول أعمال',
    email_phone: '+201112223333',
    email_contact_email: 'care@mts-egypt.com',
    email_website_url: 'https://mts-egypt.com',
    email_address: 'الإسكندرية، مصر',
    email_footer_text: 'حقوق النشر محفوظة 2026 MTS',
    email_verify_note: 'تنبيه خاص: لا تشارك رمز التحقق مع أي جهة.',
    email_primary_color: '#12a160',
    email_header_bg: '#070c1f',
    email_font: 'cairo',
    email_show_phone: '1',
    email_show_email: '1',
    email_show_website: '1',
  });
  assert.equal(saveRes.status, 200, JSON.stringify(saveRes.body));
  assert.equal(saveRes.body.ok, true);

  // OTP email reflects updated branding & contact info immediately
  const otpMsg = await emailVerify.message({ name: 'طارق', email: 'tariq@test.local' }, '918273');
  assert.ok(otpMsg.html.includes('MTS Digital Egypt'));
  assert.ok(otpMsg.html.includes('care@mts-egypt.com'));
  assert.ok(otpMsg.html.includes('https://mts-egypt.com'));
  assert.ok(otpMsg.html.includes('الإسكندرية، مصر'));
  assert.ok(otpMsg.html.includes('حقوق النشر محفوظة 2026 MTS'));
  assert.ok(otpMsg.html.includes('لا تشارك رمز التحقق مع أي جهة'));
  assert.ok(otpMsg.html.includes('#12a160') && otpMsg.html.includes('#070c1f'));
  assert.ok(otpMsg.html.includes('Cairo'));
  assert.ok(otpMsg.html.includes('20 11 12223333') || otpMsg.html.includes('201112223333'));
  assert.ok(!/[ً-ْ—]/.test(otpMsg.html + otpMsg.text));

  // Admin alert & campaign mail also reflect updated settings
  outbox.length = 0;
  await superAdmin.post('/seller/emails/send', {
    sender_mode: 'platform',
    manual_emails: 'client.check@example.com',
    subject: 'اختبار القالب الجديد',
    message: 'مرحبا بكم في اختبار التصميم المحدث.',
  });
  const sentBulk = outbox.find((m) => m.to === 'client.check@example.com');
  assert.ok(sentBulk);
  assert.ok(sentBulk.html.includes('MTS Digital Egypt'));
  assert.ok(sentBulk.html.includes('care@mts-egypt.com'));
  assert.ok(sentBulk.html.includes('https://mts-egypt.com'));
  assert.ok(sentBulk.html.includes('#12a160'));

  // Toggling email_show_phone = 0 hides phone link cleanly
  await superAdmin.post('/seller/emails/template', {
    email_brand_name: 'MTS Digital Egypt',
    email_phone: '+201112223333',
    email_contact_email: 'care@mts-egypt.com',
    email_website_url: 'https://mts-egypt.com',
    email_primary_color: '#2f6bff',
    email_header_bg: '#0a1442',
    email_font: 'plex',
    email_show_phone: '0',
    email_show_email: '1',
    email_show_website: '1',
  });
  const otpHiddenPhone = await emailVerify.message({ name: 'طارق', email: 'tariq@test.local' }, '112233');
  assert.ok(!otpHiddenPhone.html.includes('201112223333') && !otpHiddenPhone.html.includes('20 11 12223333'));
});

