'use strict';
const crypto = require('crypto');
const express = require('express');
const { OAuth2Client } = require('google-auth-library');
const { get, run } = require('../db');
const { hashPassword, verifyPassword, startSession, endSession, isStaff, isProvider, resolveGoogleUser } = require('../lib/auth');
const { normalizeWhatsapp } = require('../lib/phone');
const settings = require('../lib/settings');
const emailVerify = require('../lib/email-verify');
const googleLogin = require('../lib/google-login');
const passwordReset = require('../lib/password-reset');
const mail = require('../lib/mail');
const { notifyAdmins } = require('../lib/admin-notify');
const { str, safeNext, clean, isEmail, bool } = require('../lib/util');
const { requireAuth } = require('../middleware');
const { limiter } = require('../lib/limits');

const router = express.Router();

const loginLimiter = limiter(20, 15, 'محاولات دخول كثيرة، انتظر بضع دقائق ثم حاول مجددا');
const registerLimiter = limiter(10, 60, 'محاولات تسجيل كثيرة من هذا الجهاز، حاول لاحقا');
const googleLimiter = limiter(30, 15, 'محاولات كثيرة، حاول بعد قليل');
const verifyLimiter = limiter(30, 15, 'محاولات كثيرة، انتظر بضع دقائق ثم حاول مرة أخرى');
const codeLimiter = limiter(10, 60, 'طلبت أكوادا كثيرة، حاول بعد قليل');

const homeFor = (user) => (isStaff(user) ? '/seller' : isProvider(user) ? '/provider' : '/account');
const verifyUrl = (next) => '/auth/verify-email' + (next ? '?next=' + encodeURIComponent(next) : '');
const firstName = (name) => String(name || '').trim().split(/\s+/)[0];

// Equalise timing between unknown e-mails and wrong passwords.
let dummyHash = null;
async function burnTime(password) {
  dummyHash = dummyHash || (await hashPassword('timing-equaliser'));
  await verifyPassword(password, dummyHash);
}

const authPage = (res, view, data) => res.render(view, { nav: 'bare', noindex: true, ...data });

/* ---------- Login ---------- */
router.get('/login', (req, res) => {
  if (req.user) return res.redirect(safeNext(req.query.next, homeFor(req.user)));
  authPage(res, 'auth/login', { pageTitle: 'تسجيل الدخول', next: safeNext(req.query.next, '') });
});

router.post('/login', loginLimiter, async (req, res) => {
  const email = clean(req.body.email, 254).toLowerCase();
  const password = str(req.body.password);
  const next = safeNext(req.body.next, '');
  const errors = {};
  if (!isEmail(email)) errors.email = 'أدخل بريدا إلكترونيا صحيحا';
  if (!password) errors.password = 'أدخل كلمة المرور';
  if (Object.keys(errors).length) return res.reply({ ok: false, errors });

  const user = get('SELECT * FROM users WHERE email = ?', email);
  let valid = false;
  if (user && user.password_hash) valid = await verifyPassword(password, user.password_hash);
  else await burnTime(password);
  if (!valid) {
    const message =
      user && !user.password_hash && user.google_sub
        ? 'هذا الحساب مسجل عبر Google، ادخل بزر «المتابعة باستخدام Google»'
        : 'البريد الإلكتروني أو كلمة المرور غير صحيحة';
    return res.reply({ ok: false, message, errors: { password: message } });
  }
  if (user.is_blocked) return res.reply({ ok: false, message: 'تم إيقاف هذا الحساب. تواصل مع الدعم لمزيد من التفاصيل.' });

  startSession(req, res, user.id);
  if (await emailVerify.requiredNow(user)) {
    // Signed up but never confirmed the e-mail: send a code unless one is already waiting.
    const sent = await emailVerify.ensureCode(user);
    if (!sent.ok && !sent.wait) req.flash('error', sent.message);
    return res.reply({ ok: true, redirect: verifyUrl(next) });
  }
  const redirect = user.wa_e164 ? next || homeFor(user) : '/auth/complete-profile' + (next ? '?next=' + encodeURIComponent(next) : '');
  res.reply({ ok: true, message: `أهلا بعودتك يا ${firstName(user.name)}`, redirect });
});

/* ---------- Register ---------- */
router.get('/register', (req, res) => {
  if (req.user) return res.redirect(safeNext(req.query.next, homeFor(req.user)));
  authPage(res, 'auth/register', { pageTitle: 'إنشاء حساب جديد', next: safeNext(req.query.next, ''), needFlags: true });
});

router.post('/register', registerLimiter, async (req, res) => {
  const name = clean(req.body.name, 80);
  const email = clean(req.body.email, 254).toLowerCase();
  const password = str(req.body.password);
  const confirm = str(req.body.password_confirm);
  const wa = normalizeWhatsapp(clean(req.body.wa_country, 10), str(req.body.wa_number));
  const next = safeNext(req.body.next, '');

  const errors = {};
  if (name.length < 3) errors.name = 'اكتب اسمك الكامل (3 أحرف على الأقل)';
  if (!isEmail(email)) errors.email = 'أدخل بريدا إلكترونيا صحيحا';
  else if (get('SELECT id FROM users WHERE email = ?', email)) errors.email = 'هذا البريد مسجل مسبقا، يمكنك تسجيل الدخول مباشرة';
  if (password.length < 8) errors.password = 'كلمة المرور يجب أن تكون 8 أحرف على الأقل';
  else if (password.length > 128) errors.password = 'كلمة المرور طويلة جدا';
  if (confirm !== password) errors.password_confirm = 'كلمتا المرور غير متطابقتين';
  if (wa.error) errors.wa_number = wa.error;
  if (!bool(req.body.agree)) errors.agree = 'يجب الموافقة على الشروط والأحكام';
  if (Object.keys(errors).length) return res.reply({ ok: false, errors });

  let userId;
  try {
    userId = Number(
      run(
        'INSERT INTO users (name, email, password_hash, wa_country, wa_dial, wa_number, wa_e164) VALUES (?, ?, ?, ?, ?, ?, ?)',
        name,
        email,
        await hashPassword(password),
        wa.country,
        wa.dial,
        wa.number,
        wa.e164,
      ).lastInsertRowid,
    );
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.reply({ ok: false, errors: { email: 'هذا البريد مسجل مسبقا' } });
    throw err;
  }
  startSession(req, res, userId);
  const user = get('SELECT * FROM users WHERE id = ?', userId);
  const needVerify = await emailVerify.requiredNow(user);
  if (needVerify) {
    const sent = await emailVerify.sendCode(user, { force: true });
    if (!sent.ok) req.flash('error', sent.message);
    notifyAdmins({
      title: `تسجيل حساب جديد: ${name}`,
      badge: 'حساب جديد',
      tone: 'success',
      heading: 'تم إنشاء حساب جديد في المنصة',
      intro: `سجل مستخدم جديد (${name}) حسابا جديدا في المنصة عبر البريد الإلكتروني.`,
      details: [
        { label: 'الاسم الكامل', value: name, highlight: true },
        { label: 'البريد الإلكتروني', value: email, ltr: true },
        { label: 'رقم الواتساب', value: wa.e164, ltr: true },
        { label: 'طريقة التسجيل', value: 'البريد الإلكتروني وكلمة المرور' },
        { label: 'حالة البريد', value: 'بانتظار تأكيد الكود (OTP)' },
      ],
      actionPath: `/seller/users/${userId}`,
      actionLabel: 'عرض ملف المستخدم',
    });
    return res.reply({ ok: true, message: sent.ok ? 'أرسلنا كود التأكيد إلى بريدك' : null, redirect: verifyUrl(next || '/store') });
  }
  notifyAdmins({
    title: `تسجيل حساب جديد: ${name}`,
    badge: 'حساب جديد',
    tone: 'success',
    heading: 'تم إنشاء حساب جديد في المنصة',
    intro: `سجل مستخدم جديد (${name}) حسابا جديدا في المنصة عبر البريد الإلكتروني.`,
    details: [
      { label: 'الاسم الكامل', value: name, highlight: true },
      { label: 'البريد الإلكتروني', value: email, ltr: true },
      { label: 'رقم الواتساب', value: wa.e164, ltr: true },
      { label: 'طريقة التسجيل', value: 'البريد الإلكتروني وكلمة المرور' },
      { label: 'حالة البريد', value: 'مفعل مباشرة' },
    ],
    actionPath: `/seller/users/${userId}`,
    actionLabel: 'عرض ملف المستخدم',
  });
  res.reply({ ok: true, message: `أهلا بك يا ${firstName(name)}، حسابك جاهز`, redirect: next || '/store' });
});

/* ---------- E-mail verification (6-digit code) ---------- */
router.get('/auth/verify-email', requireAuth, async (req, res) => {
  const next = safeNext(req.query.next, '');
  if (!(await emailVerify.requiredNow(req.user))) return res.redirect(next || homeFor(req.user));
  authPage(res, 'auth/verify-email', {
    pageTitle: 'تأكيد البريد الإلكتروني',
    next,
    maskedEmail: emailVerify.maskEmail(req.user.email),
    wait: emailVerify.cooldown(req.user.id),
    hasCode: Boolean(emailVerify.activeCode(req.user)),
    minutes: emailVerify.CODE_MINUTES,
  });
});

router.post('/auth/verify-email', requireAuth, verifyLimiter, async (req, res) => {
  const next = safeNext(req.body.next, '');
  if (!(await emailVerify.requiredNow(req.user))) return res.reply({ ok: true, redirect: next || homeFor(req.user) });
  const result = emailVerify.verify(req.user, req.body.code);
  if (!result.ok) return res.reply({ ok: false, message: result.message, errors: { code: result.message } });
  notifyAdmins({
    title: `تأكيد البريد الإلكتروني: ${req.user.name}`,
    badge: 'تأكيد حساب',
    tone: 'info',
    heading: 'أكد مستخدم بريده الإلكتروني بنجاح',
    intro: `أدخل المستخدم ${req.user.name} كود التحقق وتم تفعيل بريده الإلكتروني على المنصة.`,
    details: [
      { label: 'الاسم', value: req.user.name, highlight: true },
      { label: 'البريد الإلكتروني', value: req.user.email, ltr: true },
      { label: 'رقم الواتساب', value: req.user.wa_e164 || 'غير مضاف', ltr: Boolean(req.user.wa_e164) },
    ],
    actionPath: `/seller/users/${req.user.id}`,
    actionLabel: 'عرض ملف المستخدم',
  });
  res.reply({ ok: true, message: `تم تأكيد بريدك، أهلا بك يا ${firstName(req.user.name)}`, redirect: next || homeFor(req.user) });
});

router.post('/auth/verify-email/resend', requireAuth, codeLimiter, async (req, res) => {
  if (!(await emailVerify.requiredNow(req.user))) return res.reply({ ok: true, reload: true });
  const sent = await emailVerify.sendCode(req.user);
  if (!sent.ok) return res.reply({ ok: false, message: sent.message, data: { wait: sent.wait || 0 } });
  res.reply({ ok: true, message: 'أرسلنا كودا جديدا إلى بريدك', data: { wait: sent.wait } });
});

// A typo in the address at sign-up: fix it here and the code goes to the new address.
router.post('/auth/verify-email/change', requireAuth, codeLimiter, async (req, res) => {
  if (!(await emailVerify.requiredNow(req.user))) return res.reply({ ok: true, reload: true });
  const email = clean(req.body.email, 254).toLowerCase();
  if (!isEmail(email)) return res.reply({ ok: false, errors: { email: 'أدخل بريدا إلكترونيا صحيحا' } });
  if (email === req.user.email.toLowerCase()) return res.reply({ ok: false, errors: { email: 'هذا هو بريدك الحالي نفسه' } });
  if (get('SELECT id FROM users WHERE email = ? AND id != ?', email, req.user.id)) return res.reply({ ok: false, errors: { email: 'هذا البريد مسجل في حساب آخر' } });
  try {
    run('UPDATE users SET email = ? WHERE id = ?', email, req.user.id);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.reply({ ok: false, errors: { email: 'هذا البريد مسجل في حساب آخر' } });
    throw err;
  }
  const sent = await emailVerify.sendCode({ ...req.user, email }, { force: true });
  if (!sent.ok) {
    req.flash('error', sent.message);
    return res.reply({ ok: true, reload: true });
  }
  res.reply({ ok: true, message: 'غيرنا بريدك وأرسلنا الكود إليه', reload: true });
});

/* ---------- Google ----------
 * Our own button opens Google's sign-in popup (Google Identity Services token client), which needs only the
 * site's JavaScript origin in Google Console; the server checks the access token with Google (POST
 * /auth/google/token). Without Google's script or when the popup is blocked, the button falls back to the
 * redirect flow (OpenID Connect, response_type=id_token): Google returns to /auth/google/callback with the ID
 * token in the URL fragment and that page posts it to /auth/google. That flow needs the callback URL in
 * Google Console; a short-lived cookie carries its state (anti-CSRF), nonce (anti-replay) and next page. */
let oauthClient = null;
const GOOGLE_COOKIE = 'mts_google';
const googleCookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: 10 * 60 * 1000 });

function readGoogleFlow(req) {
  try {
    const flow = JSON.parse(Buffer.from(str(req.cookies[GOOGLE_COOKIE]), 'base64url').toString('utf8'));
    return flow && typeof flow.state === 'string' && typeof flow.nonce === 'string' ? flow : null;
  } catch {
    return null;
  }
}

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

async function googleJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Google answered ${res.status}`);
  return res.json();
}

// Profile behind an access token from the popup. The token must have been issued to this site's client ID,
// so a token obtained by another app cannot be replayed here.
async function googleProfile(accessToken, clientId) {
  const info = await googleJson(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
  if (info.aud !== clientId || !(Number(info.expires_in) > 0)) throw new Error('Token was not issued for this client');
  const me = await googleJson('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!me.sub || me.sub !== info.sub) throw new Error('Profile does not match the token');
  return { sub: me.sub, email: me.email, email_verified: me.email_verified === true || me.email_verified === 'true', name: me.name, picture: me.picture };
}

// Shared by both flows once Google has vouched for the profile.
function finishGoogleSignIn(req, res, payload, next) {
  if (!payload.sub || !payload.email || !payload.email_verified) {
    return res.reply({ ok: false, message: 'يجب أن يكون البريد الإلكتروني في حساب Google موثقا' });
  }
  const existing = get('SELECT is_blocked FROM users WHERE google_sub = ? OR email = ? ORDER BY google_sub = ? DESC LIMIT 1', payload.sub, payload.email.toLowerCase(), payload.sub);
  if (existing && existing.is_blocked) return res.reply({ ok: false, message: 'تم إيقاف هذا الحساب. تواصل مع الدعم لمزيد من التفاصيل.' });
  const result = resolveGoogleUser(payload);
  if (result.error) return res.reply({ ok: false, message: result.error });
  const user = result.user;

  if (result.created) {
    notifyAdmins({
      title: `تسجيل حساب جديد عبر Google: ${user.name}`,
      badge: 'حساب جديد (Google)',
      tone: 'success',
      heading: 'تم إنشاء حساب جديد عبر Google',
      intro: `سجل مستخدم جديد (${user.name}) حسابا في المنصة باستخدام تسجيل الدخول عبر Google.`,
      details: [
        { label: 'الاسم', value: user.name, highlight: true },
        { label: 'البريد الإلكتروني', value: user.email, ltr: true },
        { label: 'طريقة التسجيل', value: 'Google (بريد موثق)' },
        { label: 'رقم الواتساب', value: user.wa_e164 || 'بانتظار إكمال الرقم', ltr: Boolean(user.wa_e164) },
      ],
      actionPath: `/seller/users/${user.id}`,
      actionLabel: 'عرض ملف المستخدم',
    });
  }

  startSession(req, res, user.id);
  if (!user.wa_e164) {
    return res.reply({
      ok: true,
      message: result.reset ? 'تم ربط حسابك بـ Google. لحماية حسابك أعد إدخال رقم الواتساب، ويمكنك تعيين كلمة مرور جديدة من الملف الشخصي.' : null,
      redirect: '/auth/complete-profile' + (next ? '?next=' + encodeURIComponent(next) : ''),
    });
  }
  res.reply({ ok: true, message: `أهلا يا ${firstName(user.name)}`, redirect: next || homeFor(user) });
}

router.post('/auth/google/token', googleLimiter, async (req, res) => {
  const clientId = googleLogin.clientId();
  if (!clientId) return res.reply({ ok: false, message: 'تسجيل الدخول عبر Google غير مفعل حاليا' });
  const accessToken = str(req.body.access_token);
  if (!accessToken || accessToken.length > 4096) return res.reply({ ok: false, message: 'تعذر التحقق من حساب Google، حاول مرة أخرى' });
  let profile;
  try {
    profile = await googleProfile(accessToken, clientId);
  } catch {
    return res.reply({ ok: false, message: 'تعذر التحقق من حساب Google، حاول مرة أخرى' });
  }
  finishGoogleSignIn(req, res, profile, safeNext(req.body.next, ''));
});

router.get('/auth/google/start', googleLimiter, (req, res) => {
  const clientId = googleLogin.clientId();
  if (!clientId) {
    req.flash('error', 'تسجيل الدخول عبر Google غير مفعل حاليا');
    return res.redirect('/login');
  }
  const flow = { state: crypto.randomBytes(16).toString('base64url'), nonce: crypto.randomBytes(16).toString('base64url'), next: safeNext(req.query.next, '') };
  res.cookie(GOOGLE_COOKIE, Buffer.from(JSON.stringify(flow)).toString('base64url'), googleCookieOptions(req));
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${req.protocol}://${req.get('host')}/auth/google/callback`,
    response_type: 'id_token',
    scope: 'openid email profile',
    nonce: flow.nonce,
    state: flow.state,
    prompt: 'select_account',
    hl: 'ar',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

router.get('/auth/google/callback', (req, res) => {
  authPage(res, 'auth/google-callback', { pageTitle: 'تسجيل الدخول عبر Google' });
});

router.post('/auth/google', googleLimiter, async (req, res) => {
  const clientId = googleLogin.clientId();
  if (!clientId) return res.reply({ ok: false, message: 'تسجيل الدخول عبر Google غير مفعل حاليا' });
  const flow = readGoogleFlow(req);
  res.clearCookie(GOOGLE_COOKIE, { path: '/' });
  const credential = str(req.body.credential);
  if (!credential || !flow || !sameSecret(str(req.body.state), flow.state)) {
    return res.reply({ ok: false, message: 'انتهت صلاحية محاولة الدخول عبر Google، ابدأ من جديد' });
  }

  let payload;
  try {
    oauthClient = oauthClient || new OAuth2Client();
    const ticket = await oauthClient.verifyIdToken({ idToken: credential, audience: clientId });
    payload = ticket.getPayload();
  } catch {
    return res.reply({ ok: false, message: 'تعذر التحقق من حساب Google، حاول مرة أخرى' });
  }
  if (!payload || !sameSecret(payload.nonce, flow.nonce)) return res.reply({ ok: false, message: 'تعذر التحقق من حساب Google، حاول مرة أخرى' });
  finishGoogleSignIn(req, res, payload, safeNext(flow.next, ''));
});

/* ---------- Mandatory WhatsApp number ---------- */
router.get('/auth/complete-profile', requireAuth, (req, res) => {
  if (req.user.wa_e164) return res.redirect(safeNext(req.query.next, homeFor(req.user)));
  authPage(res, 'auth/complete-profile', { pageTitle: 'إكمال بيانات الحساب', next: safeNext(req.query.next, ''), needFlags: true });
});

router.post('/auth/complete-profile', requireAuth, (req, res) => {
  const name = clean(req.body.name, 80) || req.user.name;
  const wa = normalizeWhatsapp(clean(req.body.wa_country, 10), str(req.body.wa_number));
  const errors = {};
  if (name.length < 3) errors.name = 'اكتب اسمك الكامل (3 أحرف على الأقل)';
  if (wa.error) errors.wa_number = wa.error;
  if (Object.keys(errors).length) return res.reply({ ok: false, errors });
  run('UPDATE users SET name = ?, wa_country = ?, wa_dial = ?, wa_number = ?, wa_e164 = ? WHERE id = ?', name, wa.country, wa.dial, wa.number, wa.e164, req.user.id);
  notifyAdmins({
    title: `إكمال بيانات الحساب: ${name}`,
    badge: 'تحديث بيانات',
    tone: 'info',
    heading: 'أكمل مستخدم بيانات حسابه وأضاف رقم الواتساب',
    intro: `أضاف المستخدم ${name} رقم الواتساب الخاص به لإكمال بيانات الحساب.`,
    details: [
      { label: 'الاسم', value: name, highlight: true },
      { label: 'البريد الإلكتروني', value: req.user.email, ltr: true },
      { label: 'رقم الواتساب', value: wa.e164, ltr: true },
    ],
    actionPath: `/seller/users/${req.user.id}`,
    actionLabel: 'عرض ملف المستخدم',
  });
  res.reply({ ok: true, message: 'حفظنا بياناتك، أهلا بك في المتجر', redirect: safeNext(req.body.next, homeFor(req.user)) });
});

/* ---------- Logout / password help ---------- */
router.post('/logout', (req, res) => {
  endSession(req, res);
  req.flash('success', 'تم تسجيل الخروج');
  res.redirect('/store');
});

/* ---------- Forgot password (6-digit code by e-mail) ----------
 * The visitor types the address, a code goes to it, and the code with a new password resets the account. The
 * address waits in a short-lived cookie between the two pages. WhatsApp stays as the way out only while
 * e-mail cannot be sent. */
const RESET_COOKIE = 'mts_reset';
const resetCookie = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: 30 * 60 * 1000 });
const resetLimiter = limiter(10, 60, 'طلبت أكوادا كثيرة، حاول بعد قليل');
const sendResetCode = (email) => passwordReset.request(email).catch((err) => console.error('[reset] could not send a code', err));

router.get('/forgot-password', async (req, res) => {
  if (req.query.change) res.clearCookie(RESET_COOKIE, { path: '/' });
  await mail.settled();
  authPage(res, 'auth/forgot', { pageTitle: 'استعادة كلمة المرور', mailReady: mail.isConfigured() });
});

router.post('/forgot-password', resetLimiter, (req, res) => {
  const email = clean(req.body.email, 254).toLowerCase();
  if (!isEmail(email)) return res.reply({ ok: false, errors: { email: 'أدخل بريدا إلكترونيا صحيحا' } });
  if (!mail.isConfigured()) {
    req.flash('error', 'إرسال البريد متوقف الآن، فاطلب الاستعادة عبر واتساب');
    return res.reply({ ok: true, reload: true });
  }
  // The code goes out in the background, so the answer is the same and as quick whether or not the address
  // has an account.
  sendResetCode(email);
  res.cookie(RESET_COOKIE, email, resetCookie(req));
  res.reply({ ok: true, redirect: '/forgot-password/code' });
});

router.get('/forgot-password/code', (req, res) => {
  const email = str(req.cookies[RESET_COOKIE]);
  if (!isEmail(email)) return res.redirect('/forgot-password');
  authPage(res, 'auth/reset', {
    pageTitle: 'كلمة مرور جديدة',
    email,
    maskedEmail: emailVerify.maskEmail(email),
    minutes: emailVerify.CODE_MINUTES,
    wait: emailVerify.COOLDOWN_SECONDS,
  });
});

router.post('/forgot-password/code', verifyLimiter, async (req, res) => {
  const email = clean(req.body.email, 254).toLowerCase();
  const password = str(req.body.password);
  const errors = {};
  if (password.length < 8) errors.password = 'كلمة المرور يجب أن تكون 8 أحرف على الأقل';
  else if (password.length > 128) errors.password = 'كلمة المرور طويلة جدا';
  if (str(req.body.password_confirm) !== password) errors.password_confirm = 'كلمتا المرور غير متطابقتين';
  if (Object.keys(errors).length) return res.reply({ ok: false, errors });
  const result = await passwordReset.reset(email, req.body.code, password);
  if (!result.ok) return res.reply({ ok: false, message: result.message, errors: { [result.field]: result.message } });
  res.clearCookie(RESET_COOKIE, { path: '/' });
  startSession(req, res, result.user.id);
  res.reply({ ok: true, message: `غيرنا كلمة المرور وسجلنا دخولك، أهلا يا ${firstName(result.user.name)}`, redirect: homeFor(result.user) });
});

router.post('/forgot-password/resend', resetLimiter, (req, res) => {
  const email = str(req.cookies[RESET_COOKIE]);
  if (!isEmail(email)) return res.reply({ ok: false, message: 'ابدأ من جديد واكتب بريدك', redirect: '/forgot-password' });
  sendResetCode(email);
  res.reply({ ok: true, message: 'إن كان البريد مسجلا عندنا فقد أرسلنا إليه كودا جديدا', data: { wait: emailVerify.COOLDOWN_SECONDS } });
});

module.exports = router;
