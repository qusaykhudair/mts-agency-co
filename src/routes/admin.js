'use strict';
const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const mail = require('../lib/mail');
const googleLogin = require('../lib/google-login');
const { get, all, run, tx } = require('../db');
const money = require('../lib/money');
const settings = require('../lib/settings');
const orders = require('../lib/orders');
const { notify } = require('../lib/notify');
const { notifyAdmins } = require('../lib/admin-notify');
const { hashPassword, endAllSessions } = require('../lib/auth');
const { fromInternational } = require('../lib/phone');
const { slugify, parseJson, ROLES, fmtDate, zonedLocal, zonedLocalToUtc } = require('../lib/format');
const services = require('../lib/services');
const emailVerify = require('../lib/email-verify');
const fees = require('../lib/seller-fees');
const { mountRequestRoutes } = require('./team');
const { imageUpload, publicUrl, removePublic, discard } = require('../lib/uploads');
const { str, clean, cleanText, lines, int, bool, color, icon, isEmail, parseEmailList, pick } = require('../lib/util');
const { paginate, requireAdmin } = require('../middleware');

const router = express.Router();

router.use(requireAdmin, (req, res, next) => {
  res.locals.nav = 'seller';
  res.locals.noindex = true;
  next();
});

// A saved category, service or payment method may bring a new icon: the icon stylesheet is written again.
router.use(['/categories', '/services', '/payment-methods'], (req, res, next) => {
  if (req.method === 'POST') res.on('finish', () => require('../lib/icons').invalidate());
  next();
});

const notFound = (what) => {
  const err = new Error(`${what} غير موجود`);
  err.status = 404;
  err.expose = true;
  return err;
};

function uniqueSlug(table, base, excludeId) {
  const root = slugify(base) || 'item';
  let n = 1;
  const candidate = () => (n === 1 ? root : `${root}-${n}`);
  while (get(`SELECT id FROM ${table} WHERE slug = ? AND id <> ?`, candidate(), excludeId || 0)) n++;
  return candidate();
}

const PM_ICONS = [
  ['fa-solid fa-building-columns', 'بنك'],
  ['fa-solid fa-mobile-screen-button', 'جوال'],
  ['fa-solid fa-wallet', 'محفظة'],
  ['fa-solid fa-money-bill-transfer', 'تحويل نقدي'],
  ['fa-solid fa-credit-card', 'بطاقة'],
  ['fa-solid fa-money-check-dollar', 'شيك/حوالة'],
  ['fa-solid fa-coins', 'عملات'],
  ['fa-brands fa-paypal', 'PayPal'],
];

/* =====================================================================
   Platforms
   ===================================================================== */
router.get('/platforms', (req, res) => {
  res.render('seller/platforms', {
    active: 'admin-platforms',
    pageTitle: 'المنصات',
    items: all(
      `SELECT pl.*, c.name AS category_name, (SELECT COUNT(*) FROM products p WHERE p.platform_id = pl.id) AS product_count
       FROM platforms pl LEFT JOIN categories c ON c.id = pl.category_id ORDER BY pl.sort_order, pl.name`,
    ),
  });
});

const platformForm = (platform) => ({
  active: 'admin-platforms',
  pageTitle: platform ? `تعديل منصة: ${platform.name}` : 'إضافة منصة',
  platform,
  categories: all('SELECT id, name FROM categories ORDER BY sort_order, id'),
});

router.get('/platforms/new', (req, res) => res.render('seller/platform-form', platformForm(null)));
router.get('/platforms/:id/edit', (req, res) => {
  const platform = get('SELECT * FROM platforms WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!platform) throw notFound('المنصة');
  res.render('seller/platform-form', platformForm(platform));
});

function savePlatform(req, res, existing) {
  const b = req.body;
  const name = clean(b.name, 60);
  if (name.length < 2) {
    discard(req.file);
    return res.reply({ ok: false, errors: { name: 'اسم المنصة مطلوب' } });
  }
  const categoryId = get('SELECT id FROM categories WHERE id = ?', int(b.category_id, { fallback: 0 }));
  let logo = existing ? existing.logo_url : null;
  const oldLogo = logo;
  if (req.file) logo = publicUrl('platforms', req.file.filename);
  else if (bool(b.remove_logo)) logo = null;
  const v = [
    name,
    uniqueSlug('platforms', clean(b.slug, 60) || name, existing && existing.id),
    categoryId ? categoryId.id : null,
    logo,
    color(b.color1, '#3e7bff'),
    color(b.color2, '#1b3fbf'),
    cleanText(b.description, 600) || null,
    bool(b.is_featured) ? 1 : 0,
    int(b.sort_order, { min: 0, max: 9999, fallback: 0 }),
    bool(b.is_active) ? 1 : 0,
  ];
  if (existing) {
    run('UPDATE platforms SET name = ?, slug = ?, category_id = ?, logo_url = ?, color1 = ?, color2 = ?, description = ?, is_featured = ?, sort_order = ?, is_active = ? WHERE id = ?', ...v, existing.id);
  } else {
    run('INSERT INTO platforms (name, slug, category_id, logo_url, color1, color2, description, is_featured, sort_order, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ...v);
  }
  if (req.file) req.file.kept = true;
  if (oldLogo && oldLogo !== logo) removePublic(oldLogo);
  notifyAdmins({
    title: `${existing ? 'تعديل منصة' : 'إضافة منصة جديدة'}: ${name}`,
    badge: 'إدارة المنصات',
    tone: 'info',
    heading: existing ? `تم تعديل المنصة «${name}»` : `تمت إضافة منصة جديدة «${name}»`,
    intro: `${req.user.name} ${existing ? 'حدث بيانات المنصة' : 'أضاف منصة جديدة في المتجر'}.`,
    details: [
      { label: 'اسم المنصة', value: name, highlight: true },
      { label: 'الحالة', value: v[9] ? 'مفعلة' : 'مخفية' },
    ],
    actor: req.user,
    actionPath: '/seller/platforms',
    actionLabel: 'إدارة المنصات',
  });
  res.reply({ ok: true, message: existing ? 'تم حفظ المنصة' : 'تمت إضافة المنصة', redirect: '/seller/platforms' });
}

router.post('/platforms', imageUpload('platforms', 'logo'), (req, res) => savePlatform(req, res, null));
router.post('/platforms/:id', imageUpload('platforms', 'logo'), (req, res) => {
  const existing = get('SELECT * FROM platforms WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!existing) {
    discard(req.file);
    throw notFound('المنصة');
  }
  savePlatform(req, res, existing);
});

router.post('/platforms/:id/delete', (req, res) => {
  const p = get('SELECT * FROM platforms WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!p) throw notFound('المنصة');
  if (get('SELECT id FROM products WHERE platform_id = ? LIMIT 1', p.id)) {
    return res.reply({ ok: false, message: 'لا يمكن حذف منصة مرتبطة بمنتجات. انقل المنتجات أو أخف المنصة بدلا من ذلك.' });
  }
  run('DELETE FROM platforms WHERE id = ?', p.id);
  if (p.logo_url) removePublic(p.logo_url);
  res.reply({ ok: true, message: 'تم حذف المنصة', reload: true });
});

/* =====================================================================
   Categories
   ===================================================================== */
router.get('/categories', (req, res) => {
  const editing = req.query.edit ? get('SELECT * FROM categories WHERE id = ?', int(req.query.edit, { fallback: 0 })) : null;
  res.render('seller/categories', {
    active: 'admin-categories',
    pageTitle: 'الأقسام',
    editing,
    items: all(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count,
              (SELECT COUNT(*) FROM platforms pl WHERE pl.category_id = c.id) AS platform_count
       FROM categories c ORDER BY c.sort_order, c.id`,
    ),
  });
});

router.post('/categories', (req, res) => {
  const b = req.body;
  const id = int(b.id, { fallback: null });
  const existing = id ? get('SELECT * FROM categories WHERE id = ?', id) : null;
  const name = clean(b.name, 60);
  if (name.length < 2) return res.reply({ ok: false, errors: { name: 'اسم القسم مطلوب' } });
  const v = [name, uniqueSlug('categories', clean(b.slug, 60) || name, existing && existing.id), icon(b.icon, 'fa-solid fa-layer-group'), cleanText(b.description, 400) || null, int(b.sort_order, { min: 0, max: 9999, fallback: 0 }), bool(b.is_active) ? 1 : 0];
  if (existing) run('UPDATE categories SET name = ?, slug = ?, icon = ?, description = ?, sort_order = ?, is_active = ? WHERE id = ?', ...v, existing.id);
  else run('INSERT INTO categories (name, slug, icon, description, sort_order, is_active) VALUES (?, ?, ?, ?, ?, ?)', ...v);
  notifyAdmins({
    title: `${existing ? 'تعديل قسم' : 'إضافة قسم جديد'}: ${name}`,
    badge: 'إدارة الأقسام',
    tone: 'info',
    heading: existing ? `تم تعديل القسم «${name}»` : `تمت إضافة قسم جديد «${name}»`,
    intro: `${req.user.name} ${existing ? 'حدث القسم' : 'أضاف قسما جديدا'}.`,
    details: [{ label: 'اسم القسم', value: name, highlight: true }],
    actor: req.user,
    actionPath: '/seller/categories',
    actionLabel: 'إدارة الأقسام',
  });
  res.reply({ ok: true, message: existing ? 'تم حفظ القسم' : 'تمت إضافة القسم', redirect: '/seller/categories' });
});

router.post('/categories/:id/delete', (req, res) => {
  const c = get('SELECT * FROM categories WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!c) throw notFound('القسم');
  if (get('SELECT id FROM products WHERE category_id = ? LIMIT 1', c.id)) {
    return res.reply({ ok: false, message: 'لا يمكن حذف قسم يحتوي على منتجات. انقلها لقسم آخر أو أخف القسم.' });
  }
  run('UPDATE platforms SET category_id = NULL WHERE category_id = ?', c.id);
  run('DELETE FROM categories WHERE id = ?', c.id);
  res.reply({ ok: true, message: 'تم حذف القسم', reload: true });
});

/* =====================================================================
   Payment methods
   ===================================================================== */
router.get('/payment-methods', (req, res) => {
  res.render('seller/payment-methods', {
    active: 'admin-payments',
    pageTitle: 'طرق الدفع',
    items: all(
      `SELECT pm.*, (SELECT COUNT(*) FROM orders o WHERE o.payment_method_id = pm.id) AS orders_count
       FROM payment_methods pm ORDER BY pm.sort_order, pm.id`,
    ).map((m) => ({ ...m, details: parseJson(m.details, []), currency: money.byCode(m.currency_code) })),
  });
});

const methodForm = (method) => ({
  active: 'admin-payments',
  pageTitle: method ? `تعديل: ${method.name}` : 'إضافة طريقة دفع',
  method: method ? { ...method, details: parseJson(method.details, []) } : null,
  currencies: money.list({ activeOnly: false }),
  icons: PM_ICONS,
});

router.get('/payment-methods/new', (req, res) => res.render('seller/payment-method-form', methodForm(null)));
router.get('/payment-methods/:id/edit', (req, res) => {
  const m = get('SELECT * FROM payment_methods WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!m) throw notFound('طريقة الدفع');
  res.render('seller/payment-method-form', methodForm(m));
});

function saveMethod(req, res, existing) {
  const b = req.body;
  const errors = {};
  const name = clean(b.name, 60);
  if (name.length < 2) errors.name = 'اسم طريقة الدفع مطلوب';
  const currency = money.byCode(clean(b.currency_code, 8).toUpperCase());
  if (!currency) errors.currency_code = 'اختر العملة';
  const raw = Array.isArray(b.details) ? b.details : Object.values(b.details || {});
  const details = raw
    .filter(Boolean)
    .map((d) => ({ label: clean(d.label, 60), value: clean(d.value, 200), copy: bool(d.copy) }))
    .filter((d) => d.label && d.value)
    .slice(0, 12);
  if (!details.length) errors.details = 'أضف تفاصيل الحساب (رقم الحساب/المحفظة واسم المستفيد)';
  if (Object.keys(errors).length) {
    discard(req.file);
    return res.reply({ ok: false, errors, message: Object.values(errors)[0] });
  }
  let logo = existing ? existing.logo_url : null;
  const oldLogo = logo;
  if (req.file) logo = publicUrl('payments', req.file.filename);
  else if (bool(b.remove_logo)) logo = null;
  const v = [
    name,
    clean(b.subtitle, 100) || null,
    b.type === 'wallet' ? 'wallet' : 'bank',
    icon(b.icon, 'fa-solid fa-building-columns'),
    color(b.color, '#2457e8'),
    logo,
    currency.code,
    JSON.stringify(details),
    lines(b.instructions, 12).join('\n') || null,
    clean(b.sender_account_label, 80) || 'رقم الحساب المحول منه',
    bool(b.is_active) ? 1 : 0,
    int(b.sort_order, { min: 0, max: 999, fallback: 0 }),
  ];
  if (existing) {
    run(
      `UPDATE payment_methods SET name = ?, subtitle = ?, type = ?, icon = ?, color = ?, logo_url = ?, currency_code = ?, details = ?,
         instructions = ?, sender_account_label = ?, is_active = ?, sort_order = ? WHERE id = ?`,
      ...v,
      existing.id,
    );
  } else {
    run(
      `INSERT INTO payment_methods (name, subtitle, type, icon, color, logo_url, currency_code, details, instructions, sender_account_label, is_active, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...v,
    );
  }
  if (req.file) req.file.kept = true;
  if (oldLogo && oldLogo !== logo) removePublic(oldLogo);
  notifyAdmins({
    title: `${existing ? 'تعديل طريقة دفع' : 'إضافة طريقة دفع'}: ${name}`,
    badge: 'طرق الدفع',
    tone: 'info',
    heading: existing ? `تم تعديل طريقة الدفع «${name}»` : `تمت إضافة طريقة دفع جديدة «${name}»`,
    intro: `${req.user.name} ${existing ? 'حدث إعدادات طريقة الدفع' : 'أضاف طريقة دفع جديدة'}.`,
    details: [
      { label: 'طريقة الدفع', value: name, highlight: true },
      { label: 'العملة', value: currency.code, ltr: true },
      { label: 'الحالة', value: v[10] ? 'مفعلة' : 'موقفة' },
    ],
    actor: req.user,
    actionPath: '/seller/payment-methods',
    actionLabel: 'إدارة طرق الدفع',
  });
  res.reply({ ok: true, message: existing ? 'تم حفظ طريقة الدفع' : 'تمت إضافة طريقة الدفع', redirect: '/seller/payment-methods' });
}

router.post('/payment-methods', imageUpload('payments', 'logo'), (req, res) => saveMethod(req, res, null));
router.post('/payment-methods/:id', imageUpload('payments', 'logo'), (req, res) => {
  const existing = get('SELECT * FROM payment_methods WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!existing) {
    discard(req.file);
    throw notFound('طريقة الدفع');
  }
  saveMethod(req, res, existing);
});

router.post('/payment-methods/:id/toggle', (req, res) => {
  const m = get('SELECT * FROM payment_methods WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!m) throw notFound('طريقة الدفع');
  run('UPDATE payment_methods SET is_active = 1 - is_active WHERE id = ?', m.id);
  res.reply({ ok: true, message: m.is_active ? 'تم إيقاف طريقة الدفع' : 'تم تفعيل طريقة الدفع', reload: true });
});

router.post('/payment-methods/:id/delete', (req, res) => {
  const m = get('SELECT * FROM payment_methods WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!m) throw notFound('طريقة الدفع');
  if (get('SELECT id FROM orders WHERE payment_method_id = ? LIMIT 1', m.id)) {
    run('UPDATE payment_methods SET is_active = 0 WHERE id = ?', m.id);
    return res.reply({ ok: true, message: 'طريقة الدفع مستخدمة في طلبات سابقة، لذلك تم إيقافها بدلا من حذفها', reload: true });
  }
  run('DELETE FROM payment_methods WHERE id = ?', m.id);
  if (m.logo_url) removePublic(m.logo_url);
  res.reply({ ok: true, message: 'تم حذف طريقة الدفع', reload: true });
});

/* =====================================================================
   Currencies
   ===================================================================== */
router.get('/currencies', (req, res) => {
  res.render('seller/currencies', {
    active: 'admin-currencies',
    pageTitle: 'العملات وأسعار الصرف',
    items: all(
      `SELECT c.*, (SELECT COUNT(*) FROM payment_methods pm WHERE pm.currency_code = c.code) AS methods_count
       FROM currencies c ORDER BY c.is_base DESC, c.sort_order, c.code`,
    ),
    defaultCurrency: settings.get('default_currency'),
  });
});

router.post('/currencies', (req, res) => {
  const rows = Array.isArray(req.body.c) ? req.body.c : Object.values(req.body.c || {});
  const errors = [];
  tx(() => {
    for (const r of rows.filter(Boolean)) {
      const cur = money.byCode(clean(r.code, 8));
      if (!cur) continue;
      const rate = Number(str(r.rate).replace(',', '.'));
      if (!cur.is_base && !(rate > 0)) {
        errors.push(`سعر صرف ${cur.code} غير صالح`);
        continue;
      }
      run(
        'UPDATE currencies SET name = ?, symbol = ?, rate = ?, decimals = ?, is_active = ?, sort_order = ? WHERE code = ?',
        clean(r.name, 40) || cur.name,
        clean(r.symbol, 8) || cur.symbol,
        cur.is_base ? 1 : rate,
        int(r.decimals, { min: 0, max: 2, fallback: Math.min(2, cur.decimals) }),
        cur.is_base ? 1 : bool(r.is_active) ? 1 : 0,
        int(r.sort_order, { min: 0, max: 99, fallback: cur.sort_order }),
        cur.code,
      );
    }
  });
  money.load();
  const def = clean(req.body.default_currency, 8).toUpperCase();
  settings.set({ default_currency: def && money.byCode(def) ? def : '' });
  res.reply({ ok: !errors.length, message: errors.length ? errors[0] : 'تم حفظ أسعار الصرف', reload: !errors.length });
});

router.post('/currencies/add', (req, res) => {
  const code = clean(req.body.code, 3).toUpperCase();
  const rate = Number(str(req.body.rate).replace(',', '.'));
  const errors = {};
  if (!/^[A-Z]{3}$/.test(code)) errors.code = 'رمز العملة 3 أحرف لاتينية مثل JOD';
  else if (money.byCode(code)) errors.code = 'العملة موجودة مسبقا';
  if (!clean(req.body.name, 40)) errors.name = 'اسم العملة مطلوب';
  if (!clean(req.body.symbol, 8)) errors.symbol = 'رمز العرض مطلوب';
  if (!(rate > 0)) errors.rate = 'سعر الصرف غير صالح';
  if (Object.keys(errors).length) return res.reply({ ok: false, errors });
  run(
    'INSERT INTO currencies (code, name, symbol, rate, decimals, is_base, is_active, sort_order) VALUES (?, ?, ?, ?, ?, 0, 1, 50)',
    code,
    clean(req.body.name, 40),
    clean(req.body.symbol, 8),
    rate,
    int(req.body.decimals, { min: 0, max: 2, fallback: 2 }),
  );
  money.load();
  notifyAdmins({
    title: `إضافة عملة جديدة: ${code}`,
    badge: 'العملات',
    tone: 'info',
    heading: `تمت إضافة العملة ${clean(req.body.name, 40)} (${code})`,
    intro: `أضاف ${req.user.name} عملة جديدة إلى المتجر.`,
    details: [
      { label: 'رمز العملة', value: code, ltr: true, highlight: true },
      { label: 'الاسم', value: clean(req.body.name, 40) },
      { label: 'سعر الصرف', value: String(rate), ltr: true },
    ],
    actor: req.user,
    actionPath: '/seller/currencies',
    actionLabel: 'إدارة العملات',
  });
  res.reply({ ok: true, message: 'تمت إضافة العملة', reload: true });
});

router.post('/currencies/:code/delete', (req, res) => {
  const cur = money.byCode(String(req.params.code || '').toUpperCase());
  if (!cur) throw notFound('العملة');
  if (cur.is_base) return res.reply({ ok: false, message: 'لا يمكن حذف العملة الأساسية' });
  if (get('SELECT id FROM payment_methods WHERE currency_code = ? LIMIT 1', cur.code) || get('SELECT id FROM orders WHERE pay_currency = ? OR base_currency = ? LIMIT 1', cur.code, cur.code)) {
    run('UPDATE currencies SET is_active = 0 WHERE code = ?', cur.code);
    money.load();
    return res.reply({ ok: true, message: 'العملة مستخدمة في طرق دفع أو طلبات، لذلك تم إيقافها بدلا من حذفها', reload: true });
  }
  run('DELETE FROM currencies WHERE code = ?', cur.code);
  money.load();
  res.reply({ ok: true, message: 'تم حذف العملة', reload: true });
});

router.post('/currencies/:code/toggle', (req, res) => {
  const code = clean(req.params.code, 8).toUpperCase();
  const cur = money.byCode(code);
  if (!cur) throw notFound('العملة');
  if (cur.is_base) return res.reply({ ok: false, message: 'لا يمكن تعطيل العملة الأساسية' });
  const next = cur.is_active ? 0 : 1;
  run('UPDATE currencies SET is_active = ? WHERE code = ?', next, code);
  money.load();
  res.reply({ ok: true, message: next ? `تم تفعيل عملة ${cur.name} على الموقع` : `تم إيقاف عملة ${cur.name} من الموقع`, reload: true });
});

// Re-price the whole catalogue in another currency and make it the base.
router.post('/currencies/:code/make-base', (req, res) => {
  const target = money.byCode(String(req.params.code || '').toUpperCase());
  if (!target) throw notFound('العملة');
  if (target.is_base) return res.reply({ ok: false, message: 'هذه هي العملة الأساسية بالفعل' });
  const r = target.rate;
  tx(() => {
    run('UPDATE product_plans SET price = CAST(ROUND(price * ?) AS INTEGER), old_price = CASE WHEN old_price IS NULL THEN NULL ELSE CAST(ROUND(old_price * ?) AS INTEGER) END', r, r);
    run('UPDATE currencies SET rate = rate / ?', r);
    run('UPDATE currencies SET is_base = CASE WHEN code = ? THEN 1 ELSE 0 END, rate = CASE WHEN code = ? THEN 1 ELSE rate END, is_active = CASE WHEN code = ? THEN 1 ELSE is_active END', target.code, target.code, target.code);
  });
  money.load();
  notifyAdmins({
    title: `تغيير العملة الأساسية إلى ${target.code}`,
    badge: 'العملات',
    tone: 'warning',
    heading: `أصبحت ${target.name} العملة الأساسية للمنصة`,
    intro: `حول ${req.user.name} العملة الأساسية وإعادة تسعير الكتالوج إلى ${target.name}.`,
    details: [{ label: 'العملة الأساسية الجديدة', value: `${target.name} (${target.code})`, highlight: true }],
    actor: req.user,
    actionPath: '/seller/currencies',
    actionLabel: 'إدارة العملات',
  });
  res.reply({ ok: true, message: `أصبحت ${target.name} العملة الأساسية وتم تحويل جميع الأسعار إليها`, reload: true });
});

/* =====================================================================
   Users
   ===================================================================== */
router.get('/users', (req, res) => {
  const q = clean(req.query.q, 80);
  const role = pick(ROLES, req.query.role) || '';
  const where = ['1 = 1'];
  const params = [];
  if (q) {
    where.push('(u.name LIKE ? OR u.email LIKE ? OR u.wa_e164 LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q.replace(/^\+?0*/, '')}%`);
  }
  if (role) {
    where.push('u.role = ?');
    params.push(role);
  }
  const total = get(`SELECT COUNT(*) AS n FROM users u WHERE ${where.join(' AND ')}`, ...params).n;
  const pg = paginate(total, req.query.page, 25);
  const roleCounts = Object.fromEntries(all('SELECT role, COUNT(*) AS n FROM users GROUP BY role').map((r) => [r.role, r.n]));
  res.render('seller/users', {
    active: 'admin-users',
    pageTitle: 'العملاء والمستخدمون',
    q,
    role,
    pg,
    roleCounts,
    items: all(
      `SELECT u.*, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders_count,
              (SELECT COALESCE(SUM(${orders.TOTAL_IN_BASE_SQL}), 0) FROM orders o WHERE o.user_id = u.id AND o.status IN ${orders.PAID_STATUSES}) AS spent
       FROM users u WHERE ${where.join(' AND ')} ORDER BY u.id DESC LIMIT ? OFFSET ?`,
      ...params,
      25,
      pg.offset,
    ),
  });
});

function loadUser(req) {
  const u = get('SELECT * FROM users WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!u) throw notFound('المستخدم');
  return u;
}

router.get('/users/:id', (req, res) => {
  const u = loadUser(req);
  res.render('seller/user', {
    active: 'admin-users',
    pageTitle: u.name,
    member: u,
    orders: all(
      `SELECT o.*, p.cover_url AS product_cover, pl.logo_url AS platform_logo, pl.color1, pl.color2
       FROM orders o LEFT JOIN products p ON p.id = o.product_id LEFT JOIN platforms pl ON pl.id = p.platform_id
       WHERE o.user_id = ? ORDER BY o.id DESC LIMIT 50`,
      u.id,
    ),
    stats: get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN o.status IN ${orders.PAID_STATUSES} THEN ${orders.TOTAL_IN_BASE_SQL} ELSE 0 END), 0) AS spent
       FROM orders o WHERE o.user_id = ?`,
      u.id,
    ),
    productCount: get('SELECT COUNT(*) AS n FROM products WHERE seller_id = ?', u.id).n,
  });
});

const adminCount = () => get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_blocked = 0").n;

router.post('/users/:id/role', (req, res) => {
  const u = loadUser(req);
  const role = pick(ROLES, req.body.role);
  if (!role) return res.reply({ ok: false, message: 'صلاحية غير صالحة' });
  if (u.id === req.user.id && role !== 'admin') return res.reply({ ok: false, message: 'لا يمكنك إزالة صلاحية المدير عن حسابك' });
  if (u.role === 'admin' && role !== 'admin' && adminCount() <= 1) return res.reply({ ok: false, message: 'يجب أن يبقى مدير واحد على الأقل' });
  // Service requests in progress must not be left with someone who can no longer open them.
  if (['provider', 'admin'].includes(u.role) && !['provider', 'admin'].includes(role)) {
    const open = get("SELECT COUNT(*) AS n FROM service_requests WHERE assigned_to = ? AND status IN ('in_progress', 'delivered', 'revision')", u.id).n;
    if (open) return res.reply({ ok: false, message: `لدى هذا العضو ${open} طلب خدمة مفتوح. أسندها إلى منفذ آخر أولا` });
  }
  const storeName = clean(req.body.store_name, 60) || u.store_name || null;
  run('UPDATE users SET role = ?, store_name = ? WHERE id = ?', role, storeName, u.id);
  // Sellers owe the monthly fee from the day they become sellers; other roles never do.
  fees.sync(u.id);
  if (role !== u.role) {
    const granted = {
      admin: ['مدير المتجر', 'يمكنك الآن إدارة المتجر وطلبات الخدمات بالكامل.', '/seller'],
      seller: ['البائع', 'يمكنك الآن الوصول إلى لوحة البائع لإدارة المنتجات والطلبات.', '/seller'],
      provider: ['منفذ الخدمات', 'ستصلك طلبات خدمات MTS Agency في لوحة الخدمات لتعمل عليها وتسلمها للعملاء.', '/provider'],
    }[role];
    notify(u.id, {
      title: granted ? `أصبح لحسابك صلاحيات ${granted[0]}` : 'تم تحديث صلاحيات حسابك',
      body: granted ? granted[1] : null,
      link: granted ? granted[2] : '/account',
      icon: 'fa-solid fa-user-shield',
      tone: 'brand',
    });
    notifyAdmins({
      title: `تغيير صلاحية مستخدم: ${u.name}`,
      badge: 'الصلاحيات',
      tone: 'warning',
      heading: `تم تغيير صلاحية الحساب إلى «${ROLES[role].label}»`,
      intro: `غير ${req.user.name} صلاحية المستخدم ${u.name}.`,
      details: [
        { label: 'المستخدم', value: u.name, highlight: true },
        { label: 'البريد', value: u.email, ltr: true },
        { label: 'الصلاحية السابقة', value: ROLES[u.role].label },
        { label: 'الصلاحية الجديدة', value: ROLES[role].label },
      ],
      actor: req.user,
      actionPath: `/seller/users/${u.id}`,
      actionLabel: 'ملف المستخدم',
    });
  }
  res.reply({ ok: true, message: 'تم تحديث صلاحيات المستخدم', reload: true });
});

router.post('/users/:id/block', (req, res) => {
  const u = loadUser(req);
  if (u.id === req.user.id) return res.reply({ ok: false, message: 'لا يمكنك إيقاف حسابك' });
  if (!u.is_blocked && u.role === 'admin' && adminCount() <= 1) return res.reply({ ok: false, message: 'لا يمكن إيقاف آخر مدير' });
  run('UPDATE users SET is_blocked = 1 - is_blocked WHERE id = ?', u.id);
  if (!u.is_blocked) endAllSessions(u.id);
  notifyAdmins({
    title: `${u.is_blocked ? 'تفعيل حساب' : 'إيقاف حساب'}: ${u.name}`,
    badge: 'أمان الحساب',
    tone: u.is_blocked ? 'success' : 'danger',
    heading: u.is_blocked ? `تمت إعادة تفعيل حساب ${u.name}` : `تم إيقاف حساب ${u.name}`,
    intro: `${req.user.name} ${u.is_blocked ? 'أعاد تفعيل الحساب' : 'أوقف الحساب وسجل خروجه'}.`,
    details: [
      { label: 'المستخدم', value: u.name, highlight: true },
      { label: 'البريد', value: u.email, ltr: true },
    ],
    actor: req.user,
    actionPath: `/seller/users/${u.id}`,
    actionLabel: 'ملف المستخدم',
  });
  res.reply({ ok: true, message: u.is_blocked ? 'تم تفعيل الحساب' : 'تم إيقاف الحساب وتسجيل خروجه', reload: true });
});

// Support case: the customer never received the code, and the admin has checked the address another way.
router.post('/users/:id/verify-email', (req, res) => {
  const u = loadUser(req);
  emailVerify.markVerified(u.id);
  res.reply({ ok: true, message: 'تم تأكيد البريد', reload: true });
});

router.post('/users/:id/password', async (req, res) => {
  const u = loadUser(req);
  const password = str(req.body.password);
  if (password.length < 8) return res.reply({ ok: false, errors: { password: 'كلمة المرور 8 أحرف على الأقل' } });
  run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), u.id);
  if (u.id !== req.user.id) endAllSessions(u.id);
  res.reply({ ok: true, message: 'تم تعيين كلمة المرور الجديدة. أرسلها للمستخدم وانصحه بتغييرها', reload: true });
});

router.post('/users/:id/whatsapp', (req, res) => {
  const u = loadUser(req);
  const wa = fromInternational(req.body.whatsapp);
  if (wa.error) return res.reply({ ok: false, errors: { whatsapp: 'اكتب الرقم بالصيغة الدولية مثل +970599123456' } });
  run('UPDATE users SET wa_country = ?, wa_dial = ?, wa_number = ?, wa_e164 = ? WHERE id = ?', wa.country, wa.dial, wa.number, wa.e164, u.id);
  res.reply({ ok: true, message: 'تم تحديث رقم الواتساب', reload: true });
});

/* =====================================================================
   Seller applications
   ===================================================================== */
router.get('/applications', (req, res) => {
  const s = settings.getAll();
  res.render('seller/applications', {
    active: 'admin-apps',
    pageTitle: 'طلبات الانضمام كبائع',
    signup: {
      open: settings.sellerApplicationsOpen(),
      switchedOn: s.seller_applications_open === '1',
      untilLocal: s.seller_applications_until ? zonedLocal(s.seller_applications_until) : '',
      until: s.seller_applications_until,
      note: s.seller_applications_note,
    },
    items: all(
      `SELECT a.*, u.name, u.email, u.wa_e164, u.role, u.created_at AS joined_at FROM seller_applications a JOIN users u ON u.id = a.user_id
       ORDER BY CASE a.status WHEN 'pending' THEN 0 ELSE 1 END, a.id DESC LIMIT 200`,
    ),
  });
});

// Open or close "become a seller", with an optional closing time and a message for the closed page.
router.post('/applications/window', (req, res) => {
  let until = '';
  const local = clean(req.body.until, 20);
  if (local) {
    const d = zonedLocalToUtc(local);
    if (!d) return res.reply({ ok: false, errors: { until: 'تاريخ غير صالح' } });
    if (d.getTime() <= Date.now()) return res.reply({ ok: false, errors: { until: 'اختر وقتا قادما، أو اترك الحقل فارغا' } });
    until = d.toISOString().replace('T', ' ').slice(0, 19);
  }
  const open = bool(req.body.open);
  settings.set({ seller_applications_open: open ? '1' : '0', seller_applications_until: open ? until : '', seller_applications_note: clean(req.body.note, 200) });
  res.reply({ ok: true, message: open ? 'فتحنا التسجيل كبائع' : 'أغلقنا التسجيل كبائع', reload: true });
});

router.post('/applications/:id/:decision', (req, res) => {
  const a = get('SELECT * FROM seller_applications WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!a) throw notFound('الطلب');
  if (a.status !== 'pending') return res.reply({ ok: false, message: 'تمت مراجعة هذا الطلب مسبقا' });
  const approve = req.params.decision === 'approve';
  if (!approve && req.params.decision !== 'reject') throw notFound('الإجراء');
  const note = cleanText(req.body.note, 400) || null;
  tx(() => {
    run("UPDATE seller_applications SET status = ?, admin_note = ?, reviewed_at = datetime('now') WHERE id = ?", approve ? 'approved' : 'rejected', note, a.id);
    if (approve) run("UPDATE users SET role = CASE WHEN role = 'admin' THEN 'admin' ELSE 'seller' END, store_name = ? WHERE id = ?", a.store_name, a.user_id);
  });
  // A new seller owes the monthly fee from today; the approval message tells them, so the hourly
  // reminder does not repeat it.
  let feeText = '';
  if (approve) {
    fees.sync(a.user_id);
    const st = fees.state(get('SELECT * FROM users WHERE id = ?', a.user_id));
    if (st.applies) {
      feeText = st.config.enforce ? ` اشتراك البائع ${st.config.label} شهريا، ادفعه قبل ${fmtDate(st.dueAt)} من صفحة اشتراك البائع.` : ` اشتراك البائع ${st.config.label} شهريا، وتدفعه من صفحة اشتراك البائع.`;
      run('UPDATE users SET fee_notice = fee_paid_until || ? WHERE id = ?', '#due', a.user_id);
    }
  }
  notify(a.user_id, {
    title: approve ? 'وافقنا على طلبك كبائع' : 'لم تتم الموافقة على طلب البائع',
    body: approve ? `متجرك «${a.store_name}» جاهز، ابدأ بإضافة منتجاتك من لوحة البائع.${feeText}` : note || 'يمكنك تعديل بياناتك وإعادة التقديم لاحقا.',
    link: approve ? '/seller' : '/account/become-seller',
    icon: approve ? 'fa-solid fa-store' : 'fa-solid fa-circle-xmark',
    tone: approve ? 'success' : 'danger',
  });
  const applicant = get('SELECT name, email FROM users WHERE id = ?', a.user_id) || {};
  notifyAdmins({
    title: `${approve ? 'قبول طلب بائع' : 'رفض طلب بائع'}: ${a.store_name}`,
    badge: 'طلبات البائعين',
    tone: approve ? 'success' : 'danger',
    heading: approve ? `تمت الموافقة على طلب البائع «${a.store_name}»` : `تم رفض طلب البائع «${a.store_name}»`,
    intro: `راجع ${req.user.name} طلب الانضمام كبائع واتخذ قرارا بشأنه.`,
    details: [
      { label: 'المتجر', value: a.store_name, highlight: true },
      { label: 'مقدم الطلب', value: applicant.name || String(a.user_id) },
      applicant.email ? { label: 'البريد', value: applicant.email, ltr: true } : null,
      { label: 'القرار', value: approve ? 'موافقة وتفعيل البائع' : 'مرفوض' },
    ],
    noteTitle: note ? 'ملاحظة الإدارة' : null,
    noteText: note || null,
    actor: req.user,
    actionPath: '/seller/applications',
    actionLabel: 'طلبات البائعين',
  });
  res.reply({ ok: true, message: approve ? 'تمت الموافقة وتفعيل صلاحيات البائع' : 'تم رفض الطلب', reload: true });
});

/* =====================================================================
   Reviews
   ===================================================================== */
router.get('/reviews', (req, res) => {
  const total = get('SELECT COUNT(*) AS n FROM reviews').n;
  const pg = paginate(total, req.query.page, 30);
  res.render('seller/reviews', {
    active: 'admin-reviews',
    pageTitle: 'التقييمات',
    pg,
    items: all(
      `SELECT r.*, p.title AS product_title, p.slug AS product_slug, o.code AS order_code FROM reviews r
       JOIN products p ON p.id = r.product_id LEFT JOIN orders o ON o.id = r.order_id ORDER BY r.id DESC LIMIT ? OFFSET ?`,
      30,
      pg.offset,
    ),
  });
});

router.post('/reviews/:id/toggle', (req, res) => {
  const r = get('SELECT * FROM reviews WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!r) throw notFound('التقييم');
  run('UPDATE reviews SET is_visible = 1 - is_visible WHERE id = ?', r.id);
  res.reply({ ok: true, message: r.is_visible ? 'تم إخفاء التقييم' : 'تم إظهار التقييم', reload: true });
});

router.post('/reviews/:id/delete', (req, res) => {
  run('DELETE FROM reviews WHERE id = ?', int(req.params.id, { fallback: 0 }));
  res.reply({ ok: true, message: 'تم حذف التقييم', reload: true });
});

/* =====================================================================
   Service requests (MTS Agency)
   ===================================================================== */
const SERVICE_TABS = [
  { key: '', label: 'الكل', statuses: null },
  { key: 'pending', label: 'جديدة', statuses: ['pending'] },
  { key: 'in_progress', label: 'قيد التنفيذ', statuses: ['in_progress', 'revision'] },
  { key: 'delivered', label: 'تم التسليم', statuses: ['delivered'] },
  { key: 'completed', label: 'مكتملة', statuses: ['completed'] },
  { key: 'cancelled', label: 'ملغاة', statuses: ['cancelled'] },
];

router.get('/service-requests', (req, res) => {
  const tab = SERVICE_TABS.find((t) => t.key === (req.query.status || '')) || SERVICE_TABS[0];
  const q = clean(req.query.q, 80);
  const memberId = int(req.query.member, { fallback: null });
  const counts = services.countsByStatus();
  const where = [];
  const params = [];
  if (tab.statuses) {
    where.push(`r.status IN (${tab.statuses.map(() => '?').join(',')})`);
    params.push(...tab.statuses);
  }
  if (memberId) {
    where.push('r.assigned_to = ?');
    params.push(memberId);
  }
  if (q) {
    where.push('(r.code LIKE ? OR r.title LIKE ? OR r.service_name LIKE ? OR c.name LIKE ? OR c.email LIKE ? OR c.wa_e164 LIKE ?)');
    params.push(...Array(5).fill(`%${q}%`), `%${q.replace(/^\+?0*/, '')}%`);
  }
  const total = services.list({ where, params, limit: 1 }).total;
  const pg = paginate(total, req.query.page, 20);
  res.render('team/requests', {
    active: 'admin-service-requests',
    pageTitle: 'طلبات الخدمات',
    // Not "scope": EJS reads a "scope" key in the data as one of its own options.
    area: 'admin',
    tabs: SERVICE_TABS.map((t) => ({
      key: t.key,
      label: t.label,
      count: t.statuses ? t.statuses.reduce((s, st) => s + (counts[st] || 0), 0) : Object.values(counts).reduce((a, b) => a + b, 0),
    })),
    tab: tab.key,
    q,
    memberId,
    team: all("SELECT id, name, role FROM users WHERE role IN ('provider', 'admin') ORDER BY role = 'admin', name"),
    pg,
    items: services.list({ where, params, limit: 20, offset: pg.offset }).items,
    base: '/seller/service-requests',
  });
});

mountRequestRoutes(router, { base: '/service-requests', active: 'admin-service-requests' });

/* ---------- The services offered ---------- */
router.get('/services', (req, res) => {
  const editing = req.query.edit ? get('SELECT * FROM services WHERE id = ?', int(req.query.edit, { fallback: 0 })) : null;
  res.render('seller/services', {
    active: 'admin-services',
    pageTitle: 'الخدمات',
    editing,
    items: all(
      `SELECT s.*, (SELECT COUNT(*) FROM service_requests r WHERE r.service_id = s.id) AS requests_count
       FROM services s ORDER BY s.sort_order, s.id`,
    ),
  });
});

router.post('/services', (req, res) => {
  const b = req.body;
  const id = int(b.id, { fallback: null });
  const existing = id ? get('SELECT * FROM services WHERE id = ?', id) : null;
  if (id && !existing) throw notFound('الخدمة');
  const name = clean(b.name, 80);
  if (name.length < 3) return res.reply({ ok: false, errors: { name: 'اكتب اسم الخدمة' } });
  const v = [
    name,
    uniqueSlug('services', clean(b.slug, 60) || name, existing && existing.id),
    icon(b.icon, 'fa-solid fa-briefcase'),
    cleanText(b.summary, 300) || null,
    cleanText(b.brief_hint, 400) || null,
    int(b.sort_order, { min: 0, max: 9999, fallback: 0 }),
    bool(b.is_active) ? 1 : 0,
  ];
  if (existing) run('UPDATE services SET name = ?, slug = ?, icon = ?, summary = ?, brief_hint = ?, sort_order = ?, is_active = ? WHERE id = ?', ...v, existing.id);
  else run('INSERT INTO services (name, slug, icon, summary, brief_hint, sort_order, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)', ...v);
  notifyAdmins({
    title: `${existing ? 'تعديل خدمة' : 'إضافة خدمة جديدة'}: ${name}`,
    badge: 'خدمات الوكالة',
    tone: 'info',
    heading: existing ? `تم تحديث الخدمة «${name}»` : `تمت إضافة خدمة جديدة «${name}»`,
    intro: `${req.user.name} ${existing ? 'حدث بيانات الخدمة' : 'أضاف خدمة وكالة جديدة'}.`,
    details: [{ label: 'اسم الخدمة', value: name, highlight: true }],
    actor: req.user,
    actionPath: '/seller/services',
    actionLabel: 'إدارة الخدمات',
  });
  res.reply({ ok: true, message: existing ? 'تم حفظ الخدمة' : 'تمت إضافة الخدمة', redirect: '/seller/services' });
});

router.post('/services/:id/delete', (req, res) => {
  const s = get('SELECT * FROM services WHERE id = ?', int(req.params.id, { fallback: 0 }));
  if (!s) throw notFound('الخدمة');
  // Past requests keep their own copy of the service name, so a used service is only hidden.
  if (get('SELECT id FROM service_requests WHERE service_id = ? LIMIT 1', s.id)) {
    run('UPDATE services SET is_active = 0 WHERE id = ?', s.id);
    return res.reply({ ok: true, message: 'الخدمة مرتبطة بطلبات سابقة، لذلك تم إخفاؤها بدلا من حذفها', reload: true });
  }
  run('DELETE FROM services WHERE id = ?', s.id);
  res.reply({ ok: true, message: 'تم حذف الخدمة', redirect: '/seller/services' });
});

/* =====================================================================
   Settings
   ===================================================================== */
// What stopped the verification mail and how to fix it, in the admin's words.
function mailProblem(h, transport) {
  const project = h.project ? `?project=${h.project}` : '';
  switch (h.reason) {
    case 'api-disabled':
      return {
        title: 'واجهة Gmail API متوقفة في مشروع Google Cloud',
        fix: 'افتح صفحة Gmail API بنفس حساب Google الذي أنشأت به المشروع واضغط Enable، ثم انتظر دقيقتين واضغط «افحص الآن».',
        link: `https://console.cloud.google.com/apis/library/gmail.googleapis.com${project}`,
        linkText: 'فتح صفحة Gmail API',
      };
    case 'scope':
      return {
        title: 'حساب Gmail لم يسمح للمتجر بإرسال البريد',
        fix: 'شغل npm run gmail-auth على جهازك، وفي شاشة Google اترك خيار إرسال البريد محددا. ضع الرمز الجديد في GMAIL_REFRESH_TOKEN على Railway ثم اضغط «افحص الآن».',
      };
    case 'revoked':
      return {
        title: 'انتهى ربط حساب Gmail أو ألغي',
        fix: 'شغل npm run gmail-auth على جهازك، وضع الرمز الجديد في GMAIL_REFRESH_TOKEN على Railway ثم اضغط «افحص الآن». إن كان التطبيق في Google Cloud على وضع Testing فالرمز ينتهي بعد 7 أيام، فانشره أولا.',
      };
    case 'client':
      return {
        title: 'قيمة GMAIL_CLIENT_ID أو GMAIL_CLIENT_SECRET غير صحيحة',
        fix: 'انسخ القيمتين من جديد من صفحة Credentials في Google Cloud وضعهما في Railway.',
        link: `https://console.cloud.google.com/apis/credentials${project}`,
        linkText: 'فتح صفحة Credentials',
      };
    case 'mailbox':
      return { title: 'خدمة Gmail غير مفعلة لهذا الحساب', fix: 'استخدم حساب Gmail عاديا، أو فعل Gmail لهذا الحساب من لوحة Google Workspace.' };
    case 'quota':
      return { title: 'وصل حساب Gmail إلى حد الإرسال اليومي', fix: 'يعود الإرسال وحده خلال يوم، ونعيد الفحص كل ساعة.' };
    case 'login':
      return { title: 'خادم SMTP رفض اسم المستخدم أو كلمة المرور', fix: 'راجع SMTP_USER و SMTP_PASS في Railway. مع Gmail استخدم كلمة مرور التطبيقات وليس كلمة مرور الحساب.' };
    case 'network':
      return transport === 'smtp'
        ? { title: 'لا نصل إلى خادم SMTP', fix: 'Railway يغلق منافذ SMTP في الخطط الأقل من Pro، فاستخدم Gmail API بدلا منه (الخطوات في ملف README).' }
        : { title: 'لا نصل إلى Google الآن', fix: 'غالبا انقطاع مؤقت، ونعيد الفحص وحدنا كل 5 دقائق.' };
    default:
      return { title: 'خادم البريد رفض الإرسال', fix: 'السبب كما وصلنا مكتوب في التفاصيل بالأسفل.' };
  }
}

// Why Google rejects a sign-in client and what to do about it, in the admin's words.
function googleProblem(status, origin) {
  return {
    deleted: 'هذا العميل محذوف من Google Cloud. استرجعه من صفحة العملاء المحذوفة إن لم تمر 30 يوما على حذفه، أو أنشئ عميلا جديدا بالخطوات أدناه والصق معرفه هنا.',
    missing: 'لا يوجد في Google عميل بهذا المعرف. انسخه كاملا من صفحة Clients في Google Cloud.',
    origin: `عنوان الموقع غير مضاف إلى Authorized JavaScript origins في هذا العميل. أضف ${origin} ثم احفظ هنا من جديد.`,
    wrong_type: 'هذا المعرف ليس لعميل من نوع Web application، وربما يكون معرف عميل البريد. أنشئ عميلا من نوع Web application بالخطوات أدناه.',
  }[status] || '';
}

/* =====================================================================
   Website Content Management (إدارة نصوص الموقع)
   ===================================================================== */
router.get('/content', (req, res) => {
  res.render('seller/content', {
    active: 'admin-content',
    pageTitle: 'إدارة نصوص الموقع',
    s: settings.getAll(),
  });
});

router.post('/content', (req, res) => {
  const b = req.body;
  const updates = {};
  const textKeys = [
    // Home
    'home_hero_badge', 'home_hero_title', 'home_hero_subtitle', 'home_search_placeholder',
    'home_feature_1', 'home_feature_2', 'home_feature_3',
    'home_video_label', 'home_video_title', 'home_video_desc',
    'home_video_point_1', 'home_video_point_2', 'home_video_point_3',
    'home_platforms_title', 'home_popular_title',
    'home_services_label', 'home_services_title', 'home_services_desc',
    'home_steps_title', 'home_step1_title', 'home_step1_desc',
    'home_step2_title', 'home_step2_desc',
    'home_step3_title', 'home_step3_desc',
    'home_clients_title', 'home_reviews_title', 'home_reviews_desc',

    // Store & Trust
    'announcement', 'hero_title', 'hero_subtitle', 'checkout_note',
    'store_trust_1_title', 'store_trust_1_desc',
    'store_trust_2_title', 'store_trust_2_desc',
    'store_trust_3_title', 'store_trust_3_desc',
    'store_trust_4_title', 'store_trust_4_desc',

    // FAQ
    'faq_how_to_buy_q', 'faq_how_to_buy_a',
    'faq_pay_q', 'faq_pay_a',
    'faq_delivery_q', 'faq_delivery_a',
    'faq_currency_q', 'faq_currency_a',

    // Footer & Identity
    'store_name', 'store_tagline', 'footer_about', 'store_address', 'footer_copyright',
    'whatsapp_number', 'support_email',
  ];

  for (const k of textKeys) {
    if (b[k] !== undefined) {
      if (k.endsWith('_desc') || k.endsWith('_subtitle') || k.endsWith('_about') || k.endsWith('_a') || k === 'checkout_note') {
        updates[k] = cleanText(b[k], 2000);
      } else {
        updates[k] = clean(b[k], 500);
      }
    }
  }

  if (updates.support_email && !isEmail(updates.support_email)) {
    return res.reply({ ok: false, errors: { support_email: 'بريد إلكتروني غير صالح' }, message: 'بريد إلكتروني غير صالح' });
  }

  if (updates.whatsapp_number) {
    const wa = fromInternational(updates.whatsapp_number);
    if (wa.error) {
      return res.reply({ ok: false, errors: { whatsapp_number: 'اكتب رقم واتساب بالصيغة الدولية مثل +201093525956' }, message: 'رقم واتساب غير صالح' });
    }
    updates.whatsapp_number = wa.e164;
  }

  settings.set(updates);
  notifyAdmins({
    title: 'تحديث نصوص الموقع',
    badge: 'محتوى الموقع',
    tone: 'info',
    heading: 'تم تحديث نصوص ومحتوى الموقع',
    intro: `حفظ ${req.user.name} تعديلات على نصوص الموقع من لوحة التحكم.`,
    details: [{ label: 'عدد الحقول المحدثة', value: String(Object.keys(updates).length) }],
    actor: req.user,
    actionPath: '/seller/content',
    actionLabel: 'إدارة نصوص الموقع',
  });
  res.reply({ ok: true, message: 'تم حفظ نصوص الموقع بنجاح', reload: true });
});

router.get('/settings', (req, res) => {
  const transport = mail.transportName();
  const origin = config.appUrl || `${req.protocol}://${req.get('host')}`;
  res.render('seller/settings', {
    active: 'admin-settings',
    pageTitle: 'إعدادات المتجر',
    s: settings.getAll(),
    envGoogle: !!config.googleClientId,
    origin,
    google: googleLogin.report().map((c) => ({ ...c, problem: googleProblem(c.status, origin) })),
    mailInfo: {
      transport,
      state: transport === 'off' ? 'off' : !['gmail', 'smtp'].includes(transport) ? 'local' : { ready: 'ready', failed: 'failed' }[mail.health.status] || 'checking',
      health: mail.health,
      from: config.mail.from || config.mail.smtp.user,
      problem: mail.health.status === 'failed' ? mailProblem(mail.health, transport) : null,
      recent: mail.recent(),
    },
    currenciesList: all(
      `SELECT c.*, (SELECT COUNT(*) FROM payment_methods pm WHERE pm.currency_code = c.code) AS methods_count
       FROM currencies c ORDER BY c.is_base DESC, c.sort_order, c.code`,
    ),
    baseCurrency: money.base(),
    defaultCurrency: settings.get('default_currency'),
  });
});

/* ---------- Mail: verification codes ---------- */
const MAIL_OFF = 'البريد غير مضبوط بعد. أضف قيم GMAIL_ على الخادم أولا';

router.post('/mail/check', async (req, res) => {
  if (mail.transportName() === 'off') return res.reply({ ok: false, message: MAIL_OFF });
  await mail.check();
  if (mail.isConfigured()) return res.reply({ ok: true, message: 'البريد يعمل، وكود التأكيد مطلوب من كل حساب جديد', reload: true });
  req.flash('error', 'البريد ما زال متوقفا. السبب وطريقة الإصلاح في بطاقة البريد');
  res.reply({ ok: true, reload: true });
});

// The same message a customer gets, with a code that opens nothing, so the admin can see it arrive.
router.post('/mail/test', async (req, res) => {
  const to = clean(req.body.email, 254).toLowerCase();
  if (!isEmail(to)) return res.reply({ ok: false, errors: { email: 'أدخل بريدا إلكترونيا صحيحا' } });
  if (mail.transportName() === 'off') return res.reply({ ok: false, message: MAIL_OFF });
  const msg = await emailVerify.message({ name: req.user.name, email: to }, String(crypto.randomInt(0, 1000000)).padStart(6, '0'));
  const sent = await mail.send({ ...msg, subject: `رسالة تجربة: ${msg.subject}`, kind: 'test', userId: req.user.id });
  if (!sent.ok) {
    req.flash('error', 'لم يقبل خادم البريد رسالة التجربة. السبب في بطاقة البريد');
    return res.reply({ ok: true, reload: true });
  }
  res.reply({ ok: true, message: `أرسلنا رسالة التجربة إلى ${to}. افتح البريد وتأكد أنها وصلت`, reload: true });
});

router.post('/settings', async (req, res) => {
  const b = req.body;
  const errors = {};
  const wa = fromInternational(b.whatsapp_number);
  if (wa.error) errors.whatsapp_number = 'اكتب رقم واتساب المتجر بالصيغة الدولية مثل +201093525956';
  const email = clean(b.support_email, 120);
  if (email && !isEmail(email)) errors.support_email = 'بريد إلكتروني غير صالح';
  const url = (v) => {
    const s = clean(v, 300);
    return /^https?:\/\//i.test(s) ? s : '';
  };
  const googleId = clean(b.google_client_id, 200);
  if (googleId && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(googleId)) errors.google_client_id = 'المعرف يجب أن ينتهي بـ .apps.googleusercontent.com';
  // Search Console and Bing hand out a whole <meta> tag; only the code inside it is kept.
  const verification = (field) => {
    const raw = clean(b[field], 400);
    const code = ((/content\s*=\s*["']([^"']+)["']/i.exec(raw) || [])[1] || raw).trim();
    if (code && !/^[\w.+=-]{8,120}$/.test(code)) errors[field] = 'انسخ الرمز كما هو، أو الصق وسم meta كاملا';
    return code;
  };
  const googleVerification = verification('google_site_verification');
  const bingVerification = verification('bing_site_verification');
  let extraAlertEmails;
  if (b.admin_alert_emails !== undefined) {
    const parsedAlerts = parseEmailList(b.admin_alert_emails);
    if (parsedAlerts.invalid.length) errors.admin_alert_emails = `بريد إلكتروني غير صالح: ${parsedAlerts.invalid.slice(0, 3).join('، ')}`;
    else extraAlertEmails = parsedAlerts.valid.join('\n');
  }
  if (Object.keys(errors).length) return res.reply({ ok: false, errors, message: Object.values(errors)[0] });
  settings.set({
    store_name: clean(b.store_name, 60) || 'MTS Store',
    store_tagline: clean(b.store_tagline, 80),
    whatsapp_number: wa.e164,
    support_email: email,
    facebook_url: url(b.facebook_url),
    instagram_url: url(b.instagram_url),
    announcement: clean(b.announcement, 200),
    hero_title: clean(b.hero_title, 120) || settings.DEFAULTS.hero_title,
    hero_subtitle: cleanText(b.hero_subtitle, 300) || settings.DEFAULTS.hero_subtitle,
    checkout_note: cleanText(b.checkout_note, 400),
    google_client_id: googleId,
    google_site_verification: googleVerification,
    bing_site_verification: bingVerification,
    auto_complete_days: String(int(b.auto_complete_days, { min: 1, max: 60, fallback: 3 })),
    service_auto_complete_days: String(int(b.service_auto_complete_days, { min: 1, max: 90, fallback: 7 })),
    max_quantity: String(int(b.max_quantity, { min: 1, max: 100, fallback: 10 })),
    sellers_can_approve: bool(b.sellers_can_approve) ? '1' : '0',
    ...(b.alert_settings_present === '1' || b.admin_email_notifications !== undefined
      ? { admin_email_notifications: bool(b.admin_email_notifications) ? '1' : '0' }
      : {}),
    ...(extraAlertEmails !== undefined ? { admin_alert_emails: extraAlertEmails } : {}),
    ...(b.default_currency !== undefined ? { default_currency: clean(b.default_currency, 8).toUpperCase() } : {}),
  });
  notifyAdmins({
    title: 'تحديث إعدادات المتجر',
    badge: 'الإعدادات',
    tone: 'info',
    heading: 'تم حفظ إعدادات المتجر والنظام',
    intro: `حدث ${req.user.name} إعدادات المنصة العامة.`,
    details: [
      { label: 'اسم المتجر', value: clean(b.store_name, 60) || 'MTS Store' },
      { label: 'الإشعارات البريدية للإدارة', value: settings.get('admin_email_notifications') !== '0' ? 'مفعلة' : 'موقفة' },
    ],
    actor: req.user,
    actionPath: '/seller/settings',
    actionLabel: 'إعدادات المتجر',
  });
  // Saving asks Google again, so a client fixed or replaced in Google Cloud is picked up at once.
  await googleLogin.checkAll();
  if (googleLogin.broken()) {
    req.flash('error', 'حفظنا الإعدادات، لكن Google يرفض معرف تسجيل الدخول، فزر Google مخفي عن العملاء. السبب في بطاقة Google');
    return res.reply({ ok: true, reload: true });
  }
  res.reply({ ok: true, message: 'تم حفظ إعدادات المتجر', reload: true });
});

module.exports = router;
