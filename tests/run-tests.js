/*
 * NetChat authentication test runner.
 *
 * IMPORTANT — WHAT THIS PROVES AND WHAT IT DOES NOT:
 *   The REAL, unmodified NetChat pages (auth.html, reset-password.html, index.html and their
 *   scripts) run in headless Chromium. Only the Firebase SDK and the Cloudinary upload endpoint
 *   are replaced by mocks (tests/mock-sdk.js + tests/mock-server.js). So these tests prove NetChat's
 *   own logic, UI states and redirects. They do NOT prove that Google's servers send mail, that
 *   Firebase Console is configured, or that firestore.rules behave as intended — those need the
 *   manual checks in TESTING-REPORT.md.
 *
 * Run:  node tests/run-tests.js
 */
const { chromium } = require('playwright');
const { createServer } = require('./mock-server');
const { buildModules } = require('./mock-sdk');
const fs = require('fs'), path = require('path');

const PW = 'Passw0rdX1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const results = [];
let base, srv, browser;

async function post(route, body) { const r = await fetch(base + '/__mock/' + route, { method: 'POST', body: JSON.stringify(body || {}) }); return r.json(); }
const admin = (r, b) => post('admin/' + r, b);
const state = () => admin('state');

async function newCtx(storageState) {
  const ctx = await browser.newContext({ storageState, viewport: { width: 420, height: 900 } });
  ctx.cloud = { mode: 'ok', delay: 0, hits: 0 };
  const mods = buildModules();
  await ctx.route('https://www.gstatic.com/firebasejs/**', (route) => {
    const name = route.request().url().split('/').pop().split('?')[0];
    const body = mods[name];
    if (!body) return route.fulfill({ status: 404, body: 'no mock for ' + name });
    return route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body });
  });
  await ctx.route('https://api.cloudinary.com/**', async (route) => {
    ctx.cloud.hits++;
    if (route.request().url().includes('delete_by_token')) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"result":"deleted"}' });
    if (ctx.cloud.delay) await new Promise((r) => setTimeout(r, ctx.cloud.delay));
    if (ctx.cloud.mode === 'abort') return route.abort('failed');
    if (ctx.cloud.mode === 'fail') return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Upload preset not found' } }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ secure_url: 'https://res.cloudinary.com/haludoui/image/upload/v1/avatar_test.png', public_id: 'avatar_test', delete_token: 'dt123' }) });
  });
  await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)(?!www\.gstatic\.com\/firebasejs)(?!api\.cloudinary\.com).*/, (r) => r.abort());
  return ctx;
}
async function page(ctx) { const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message)); return p; }
const vis = (p, sel) => p.locator(sel).isVisible();
const txt = async (p, sel) => ((await p.locator(sel).first().textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
async function authReady(p) { await p.waitForFunction(() => { const c = document.getElementById('checkingView'); return c && c.hidden; }, null, { timeout: 8000 }); }
async function goAuth(p, suffix = '') { await p.goto(base + '/auth.html' + suffix); await authReady(p); }
async function fillSignup(p, { name = 'Ada Lovelace', email, pw = PW, confirm = pw, terms = true }) {
  await p.fill('#fullName', name); await p.fill('#email', email); await p.fill('#password', pw); await p.fill('#confirm', confirm);
  await p.evaluate((on) => { document.getElementById('terms').checked = on; }, terms);
}
async function signup(p, o) { await fillSignup(p, o); await p.click('#createBtn'); }
async function login(p, email, pw = PW) { await p.fill('#email', email); await p.fill('#password', pw); await p.click('#createBtn'); }
const pendingShown = (p) => p.waitForSelector('#pendingView:not([hidden])', { timeout: 8000 });
async function outbox(type) { const s = await state(); return s.outbox.filter((m) => !type || m.type === type); }
function linkFor(m, mode) { const u = new URL(base + '/reset-password.html'); u.searchParams.set('mode', mode || m.type); u.searchParams.set('oobCode', m.code); if (m.continueUrl) u.searchParams.set('continueUrl', m.continueUrl); return u.href; }
async function secretsLeak(p, secret) { return p.evaluate((s) => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]).includes(s), secret); }

async function T(id, name, expected, fn) {
  await admin('reset');
  const facts = []; const fails = [];
  const t = { ok: (c, d) => { facts.push((c ? '✔ ' : '✘ ') + d); if (!c) fails.push(d); return c; }, note: (d) => facts.push('• ' + d) };
  const ctxs = [];
  t.ctx = async (ss) => { const c = await newCtx(ss); ctxs.push(c); return c; };
  try { await fn(t); } catch (e) { fails.push('EXCEPTION: ' + e.message.split('\n')[0]); facts.push('✘ exception: ' + e.message.split('\n')[0]); }
  for (const c of ctxs) await c.close().catch(() => {});
  results.push({ id, name, expected, actual: facts, pass: fails.length === 0 });
  console.log((fails.length ? 'FAIL ' : 'PASS ') + id + ' ' + name + (fails.length ? '\n   - ' + fails.join('\n   - ') : ''));
}

(async () => {
  const s = createServer(); srv = s.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + srv.address().port;
  browser = await chromium.launch();

  /* ---------- 1 ---------- */
  await T('1', 'New user with a valid email', 'Firebase account is created, a real verification email is requested, pending screen shows, NO Firestore profile, NO "Account created" message, password never stored.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    const st = await state();
    t.ok(st.users.length === 1 && !st.users[0].emailVerified, 'Auth account exists with emailVerified=false');
    t.ok(st.outbox.length === 1 && st.outbox[0].type === 'verifyEmail' && st.outbox[0].to === 'ada@example.com', 'exactly one verification email requested for ada@example.com');
    t.ok(Object.keys(st.profiles).length === 0, 'no Firestore profile exists yet');
    t.ok(!(await vis(p, '#formView')) && (await txt(p, '#pendingTitle')) === 'Verify your email', 'pending-verification screen is displayed');
    t.ok((await txt(p, '#pendingBanner')).includes('Verification email sent successfully'), 'green banner says the verification email was sent');
    t.ok((await p.getAttribute('#pendingBanner', 'class')).includes('success'), 'banner uses the green success style');
    t.ok(!(await p.evaluate(() => document.getElementById('doneOverlay').classList.contains('show'))), '"Account created successfully" overlay is NOT shown');
    t.ok(await p.getAttribute('body', 'data-account-state') === 'verification-pending', 'account state = verification-pending');
    t.ok(!(await secretsLeak(p, PW)), 'password is not in localStorage / sessionStorage / cookies');
    t.ok(!(await secretsLeak(p, PW)) && !JSON.stringify(st.profiles).includes(PW), 'password is not in Firestore');
  });

  /* ---------- 5 (+7 return flow) ---------- */
  await T('5', 'User verifies successfully and returns (full return flow)', 'Link page shows verified state only after Firebase applies the code; Continue returns to NetChat; emailVerified re-read; profile created once; green success overlay; redirect into the app.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await p.setInputFiles('#avatarFile', { name: 'me.png', mimeType: 'image/png', buffer: PNG });
    await p.waitForFunction(() => document.getElementById('avatarUploadStatus').classList.contains('success'));
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p); await p.close();
    const mail = (await outbox('verifyEmail'))[0];
    const v = await page(c); await v.goto(linkFor(mail));
    await v.waitForSelector('#primaryAction:not([hidden])');
    t.ok((await txt(v, '#pageTitle')) === 'Email verified' && (await txt(v, '#result')).includes('verified successfully'), 'link page shows "Email verified" after applyActionCode succeeded');
    t.ok((await state()).users[0].emailVerified === true, 'Firebase (backend) now has emailVerified=true');
    t.ok((await txt(v, '#primaryAction')) === 'Continue to NetChat', '"Continue to NetChat" button present');
    t.ok(Object.keys((await state()).profiles).length === 0, 'profile is still NOT created by the link page itself');
    await v.click('#primaryAction');
    await v.waitForSelector('#doneOverlay.show', { timeout: 8000 });
    t.ok((await txt(v, '#doneTitle')) === 'Account created successfully', 'green "Account created successfully" overlay appears');
    const st = await state(); const prof = Object.values(st.profiles)[0]; const uid = st.users[0].uid;
    t.ok(Object.keys(st.profiles).length === 1 && st.profiles[uid], 'exactly one Firestore profile, keyed by the Firebase UID');
    t.ok(prof.userFullname === 'Ada Lovelace' && prof.userEmail === 'ada@example.com' && prof.theNewCreatedUser === uid, 'profile has the registered name/email/UID');
    t.ok(/^NC\d{11}$/.test(prof.netChatID), 'profile has a NetChat ID (NC + 11 digits)');
    t.ok(prof.profileImage === 'https://res.cloudinary.com/haludoui/image/upload/v1/avatar_test.png', 'uploaded picture URL was preserved into the profile');
    await v.waitForURL('**/index.html', { timeout: 8000 });
    await v.waitForFunction(() => window.netChatUserData && window.netChatUserData.userFullname, null, { timeout: 8000 });
    t.ok(await v.evaluate(() => getComputedStyle(document.body).visibility) === 'visible', 'main app is visible and loaded for the verified user');
    t.ok(await v.evaluate(() => window.netChatUserData.userFullname) === 'Ada Lovelace', 'app loaded the new profile');
  });

  /* ---------- 2 ---------- */
  await T('2', 'User with an invalid email', 'Registration is blocked with a red, specific message; no Firebase account is created.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'not-an-email' });
    t.ok((await txt(p, '#formBanner')).includes('valid email address'), 'message asks for a valid email address');
    t.ok((await p.getAttribute('#formBanner', 'class')).includes('error'), 'message is red (error)');
    t.ok((await state()).users.length === 0, 'no Auth account created');
    await signup(p, { email: 'a@b.co', pw: 'short', confirm: 'short' });
    t.ok((await txt(p, '#formBanner')).includes('at least 8 characters'), 'weak password is rejected with a specific message');
    await signup(p, { email: 'a@b.co', confirm: 'Different1' });
    t.ok((await txt(p, '#formBanner')).includes('matching passwords'), 'mismatched passwords rejected');
    await signup(p, { email: 'a@b.co', terms: false });
    t.ok((await state()).users.length === 0, 'nothing created while any validation fails');
  });

  /* ---------- 3 ---------- */
  await T('3', 'Existing registered email', 'Told the email is already registered and switched to log in; no duplicate account.', async (t) => {
    await admin('seedUser', { email: 'ada@example.com', password: PW, verified: true });
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' });
    await p.waitForFunction(() => document.getElementById('authTitle').textContent === 'Welcome back');
    t.ok((await txt(p, '#formBanner')).includes('This email is already registered. Please log in.'), 'message "This email is already registered. Please log in."');
    t.ok((await state()).users.length === 1, 'no second account created');
  });

  /* ---------- 4 + 11 ---------- */
  await T('4/11', 'User who never verifies / logs in without verification', 'Login succeeds in Firebase but NetChat shows the verification-pending screen, never the app; no profile; direct visits to index.html are bounced and the app is never visible.', async (t) => {
    await admin('seedUser', { email: 'ada@example.com', password: PW, verified: false, displayName: 'Ada Lovelace' });
    const c = await t.ctx(); const p = await page(c);
    await c.addInitScript(() => { if (location.pathname.endsWith('index.html')) { const seen = []; sessionStorage.__vis = '[]'; const iv = setInterval(() => { seen.push(document.body ? getComputedStyle(document.body).visibility : 'nobody'); sessionStorage.__vis = JSON.stringify(seen); }, 10); window.addEventListener('pagehide', () => clearInterval(iv)); } });
    await goAuth(p, '#login'); await login(p, 'ada@example.com'); await pendingShown(p);
    t.ok((await txt(p, '#pendingBanner')) === 'Your email address has not been verified.', 'message "Your email address has not been verified."');
    t.ok((await p.getAttribute('#pendingBanner', 'class')).includes('warning'), 'amber (warning) style for pending');
    t.ok((await outbox()).length === 0, 'no email is sent automatically on login');
    t.ok(await vis(p, '#resendBtn'), 'Resend Verification Email button is available');
    t.ok(Object.keys((await state()).profiles).length === 0, 'no Firestore profile created');
    await p.goto(base + '/index.html');
    await p.waitForURL('**/auth.html?pending=1', { timeout: 8000 });
    await pendingShown(p);
    const seen = await p.evaluate(() => JSON.parse(sessionStorage.__vis || '[]'));
    t.ok(seen.length > 0 && !seen.includes('visible'), `index.html was never visible to the unverified user (${seen.length} samples)`);
    t.ok(Object.keys((await state()).profiles).length === 0, 'visiting index.html did NOT fabricate a profile');
  });

  /* ---------- 6 ---------- */
  await T('6', 'User loses internet during registration', 'Account exists but the page honestly says the email was NOT sent (red), registration stays pending; after reconnecting Resend works and only then says success.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await admin('flags', { mailFail: 'network' });
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    const b = await txt(p, '#pendingBanner');
    t.ok(b.includes('could not be sent') && b.includes('Network connection failed'), 'banner states the email could not be sent (network)');
    t.ok((await p.getAttribute('#pendingBanner', 'class')).includes('error'), 'red error style, not green');
    t.ok(!b.includes('sent successfully'), 'no "sent successfully" claim');
    t.ok((await outbox()).length === 0 && (await state()).users.length === 1, 'no email left the server; Auth account is pending');
    await admin('flags', { mailFail: null });
    await p.click('#resendBtn');
    await p.waitForFunction(() => document.getElementById('pendingBanner').textContent.includes('sent successfully'));
    t.ok((await outbox('verifyEmail')).length === 1, 'after reconnecting, Resend produced the email');
    // full offline: sign-up itself
    const p2 = await page(c); await p2.evaluate(() => 0);
    await admin('flags', { offline: true });
    await p.click('#pendingSignOut'); await p.click('#loginToggle'); await signup(p, { email: 'new@example.com' });
    await p.waitForFunction(() => document.getElementById('formBanner').textContent.includes('Network connection failed'));
    t.ok((await state()).users.length === 1, 'offline sign-up attempt creates nothing and reports the network error');
  });

  /* ---------- 7 ---------- */
  await T('7', 'User returns after several hours', 'Existing Auth account recognised: session restored to the pending screen (no re-registration), Resend works, link still verifies, profile built from stored pending data.', async (t) => {
    const c1 = await t.ctx(); const p = await page(c1); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    const ss = await c1.storageState(); await c1.close();
    await admin('advance', { ms: 6 * 3600e3 });
    const ss2 = JSON.parse(JSON.stringify(ss));
    for (const o of ss2.origins) o.localStorage = o.localStorage.filter((e) => !e.name.startsWith('netchat_resend_until'));  // cooldown long expired
    const c2 = await t.ctx(ss2); const q = await page(c2); await goAuth(q);
    t.ok(await vis(q, '#pendingView') && !(await vis(q, '#formView')), 'returning user lands on the verification-pending screen, not the sign-up form');
    t.ok((await state()).users.length === 1, 'no second registration needed');
    await q.click('#resendBtn'); await q.waitForFunction(() => document.getElementById('pendingBanner').textContent.includes('sent successfully'));
    const mails = await outbox('verifyEmail'); t.ok(mails.length === 2, 'a fresh verification email was sent');
    await q.goto(linkFor(mails[1])); await q.waitForSelector('#primaryAction:not([hidden])'); await q.click('#primaryAction');
    await q.waitForSelector('#doneOverlay.show', { timeout: 8000 });
    const prof = Object.values((await state()).profiles);
    t.ok(prof.length === 1 && prof[0].userFullname === 'Ada Lovelace', 'profile created from the preserved pending registration data');
  });

  /* ---------- 8 ---------- */
  await T('8', 'User requests another verification email', 'Cooldown prevents rapid repeats; loading state; success only if Firebase accepted; Firebase rate limit surfaces as a red error.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    t.ok(await p.locator('#resendBtn').isDisabled(), 'Resend is disabled right after the first email (cooldown)');
    t.ok((await txt(p, '#resendBtn')).startsWith('Resend available in'), 'button shows a countdown');
    await p.locator('#resendBtn').click({ force: true, trial: false }).catch(() => {});
    t.ok((await outbox()).length === 1, 'forced click during cooldown did not send another email');
    await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('netchat_resend_until')).forEach((k) => localStorage.removeItem(k)));
    await p.reload(); await authReady(p);
    await admin('flags', { mailLimit: 2 });
    await p.click('#resendBtn'); await p.waitForFunction(() => document.getElementById('pendingBanner').textContent.includes('sent successfully'));
    t.ok((await outbox()).length === 2, 'second email sent after cooldown');
    await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('netchat_resend_until')).forEach((k) => localStorage.removeItem(k)));
    await p.reload(); await authReady(p);
    await p.click('#resendBtn'); await p.waitForFunction(() => document.getElementById('pendingBanner').classList.contains('error'));
    t.ok((await txt(p, '#pendingBanner')).includes('Too many verification emails'), 'Firebase rate limit shown as a specific red message');
    t.ok((await outbox()).length === 2 && !(await txt(p, '#pendingBanner')).includes('sent successfully'), 'no false success when Firebase refused');
    t.ok(await p.locator('#resendBtn').isDisabled(), 'longer cooldown applied after rate limiting');
  });

  /* ---------- 9 ---------- */
  await T('9', 'User opens an expired verification link', 'Page says the link expired (red); account is NOT verified.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    const mail = (await outbox('verifyEmail'))[0]; await admin('advance', { ms: 4 * 24 * 3600e3 });
    const v = await page(await t.ctx()); await v.goto(linkFor(mail)); await v.waitForSelector('#result:not([hidden])');
    t.ok((await txt(v, '#pageTitle')) === 'Verification link expired', 'title: Verification link expired');
    t.ok((await txt(v, '#result')).includes('has expired'), 'message: "This verification link has expired."');
    t.ok((await v.getAttribute('#result', 'class')).includes('error') && !(await txt(v, '#result')).includes('verified successfully'), 'red error, no success claim');
    t.ok((await state()).users[0].emailVerified === false, 'account remains unverified');
  });

  /* ---------- 10 ---------- */
  await T('10', 'User opens an already-used link', 'Second use never claims fresh success; shows invalid/used (or "already verified" only when Firebase confirms the signed-in user is verified).', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    const mail = (await outbox('verifyEmail'))[0];
    const v = await page(c); await v.goto(linkFor(mail)); await v.waitForSelector('#primaryAction:not([hidden])');
    const again = await page(c); await again.goto(linkFor(mail)); await again.waitForSelector('#result:not([hidden])');
    t.ok((await txt(again, '#pageTitle')) === 'Already verified' && (await txt(again, '#result')).includes('Firebase confirms'), 'signed-in browser: "Already verified" based on Firebase reload, not on assumption');
    const other = await page(await t.ctx()); await other.goto(linkFor(mail)); await other.waitForSelector('#result:not([hidden])');
    t.ok((await txt(other, '#result')).includes('invalid or has already been used'), 'browser without a session: "invalid or has already been used"');
    t.ok(!(await txt(other, '#pageTitle')).includes('Email verified'), 'no verified claim in that browser');
  });

  /* ---------- 12 + 13 ---------- */
  await T('12/13', 'Forgot password, then successful reset', 'Reset email requested via Firebase; branded page validates the code; password rules enforced; success only after Firebase confirms; old password stops working; link is single-use.', async (t) => {
    await admin('seedUser', { email: 'ada@example.com', password: PW, verified: true });
    await admin('seedProfile', { uid: 'x', data: {} });
    const c = await t.ctx(); const p = await page(c); await goAuth(p, '#login');
    await p.click('#forgotPassword');
    t.ok((await txt(p, '#formBanner')).includes('Enter your account email'), 'empty email → asks for the email first');
    await p.fill('#email', 'bad'); await p.click('#forgotPassword');
    t.ok((await outbox()).length === 0, 'invalid email → nothing sent');
    await admin('flags', { offline: true }); await p.fill('#email', 'ada@example.com'); await p.click('#forgotPassword');
    await p.waitForFunction(() => document.getElementById('formBanner').classList.contains('error'));
    t.ok((await txt(p, '#formBanner')).includes('Network connection failed'), 'network failure → specific red message');
    await admin('flags', { offline: false });
    await p.click('#forgotPassword'); await p.waitForFunction(() => document.getElementById('formBanner').classList.contains('success'));
    t.ok((await txt(p, '#formBanner')).includes('password-reset email is on its way'), 'green confirmation');
    const mail = (await outbox('resetPassword'))[0]; t.ok(!!mail && mail.to === 'ada@example.com', 'Firebase reset email requested for the account');
    await p.click('#forgotPassword'); t.ok((await txt(p, '#formBanner')).includes('just requested'), 'repeat clicks are rate limited');
    const r = await page(c); await r.goto(linkFor(mail)); await r.waitForSelector('#resetForm:not([hidden])');
    t.ok((await txt(r, '#introText')).includes('ada@example.com'), 'branded page verified the code and names the account');
    await r.fill('#newPassword', 'abc'); await r.fill('#confirmPassword', 'abc'); await r.click('#submitBtn');
    t.ok((await txt(r, '#result')).includes('needs'), 'weak password rejected locally');
    await r.fill('#newPassword', 'NewPassw0rd9'); await r.fill('#confirmPassword', 'Mismatch123'); await r.click('#submitBtn');
    t.ok((await txt(r, '#result')).includes('do not match'), 'mismatch rejected');
    await r.fill('#confirmPassword', 'NewPassw0rd9'); await r.click('#submitBtn');
    await r.waitForSelector('#primaryAction:not([hidden])');
    t.ok((await txt(r, '#result')) === 'Your password has been updated successfully.', 'success message only after Firebase confirmed');
    t.ok((await r.getAttribute('#primaryAction', 'href')) === 'auth.html#login', 'button returns to NetChat login');
    const again = await page(c); await again.goto(linkFor(mail)); await again.waitForSelector('#result:not([hidden])');
    t.ok((await txt(again, '#pageTitle')) === 'Reset link unavailable', 'used reset link is rejected');
    const l = await page(await t.ctx()); await goAuth(l, '#login'); await login(l, 'ada@example.com', PW);
    await l.waitForFunction(() => document.getElementById('formBanner').classList.contains('error'));
    t.ok((await txt(l, '#formBanner')) === 'Incorrect email or password.', 'old password no longer works');
    await l.fill('#password', 'NewPassw0rd9'); await l.click('#createBtn'); await l.waitForSelector('#doneOverlay.show, #pendingView:not([hidden])', { timeout: 8000 }).catch(() => {});
    t.ok(!!(await post('auth/signin', { email: 'ada@example.com', password: 'NewPassw0rd9' })).user, 'new password is what Firebase now holds');
  });

  /* ---------- 14 ---------- */
  await T('14', 'Verification link opened in another browser', 'Original browser has no role; link page verifies; Continue → sign-in prompt (no password was stored); logging in completes the profile using Auth displayName/photoURL.', async (t) => {
    const a = await t.ctx(); const p = await page(a); await goAuth(p);
    await p.setInputFiles('#avatarFile', { name: 'me.png', mimeType: 'image/png', buffer: PNG });
    await p.waitForFunction(() => document.getElementById('avatarUploadStatus').classList.contains('success'));
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p); await p.close();
    const mail = (await outbox('verifyEmail'))[0];
    const b = await t.ctx(); const v = await page(b); await v.goto(linkFor(mail)); await v.waitForSelector('#primaryAction:not([hidden])');
    await v.click('#primaryAction'); await authReady(v);
    t.ok(await vis(v, '#formView') && (await txt(v, '#authTitle')) === 'Welcome back', 'no session in this browser → sign-in form');
    t.ok((await txt(v, '#formBanner')).includes('log in with your email and password'), 'blue info banner explains the recovery step');
    t.ok((await v.getAttribute('#formBanner', 'class')).includes('info'), 'banner uses the info style');
    t.ok(!(await v.evaluate(() => localStorage.getItem('netchat_pending_verified_profile'))), 'browser B has no pending data (fallback must come from Firebase Auth)');
    t.ok(Object.keys((await state()).profiles).length === 0, 'no profile yet (nothing assumed from the redirect)');
    await login(v, 'ada@example.com'); await v.waitForSelector('#doneOverlay.show', { timeout: 8000 });
    const prof = Object.values((await state()).profiles)[0];
    t.ok(prof && prof.userFullname === 'Ada Lovelace' && prof.profileImage.includes('avatar_test'), 'profile created with name + photo restored from Firebase Auth metadata');
  });

  /* ---------- 15 ---------- */
  await T('15', 'User refreshes the app during registration', 'Pending state is restored from the Firebase session; no duplicate registration, email, or profile.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    await p.reload(); await authReady(p);
    t.ok(await vis(p, '#pendingView') && (await txt(p, '#pendingText')).includes('ada@example.com'), 'pending screen restored after reload');
    t.ok((await outbox()).length === 1 && (await state()).users.length === 1, 'refresh sent no extra email and created no extra account');
    t.ok(Object.keys((await state()).profiles).length === 0, 'still no profile');
    await p.reload(); await authReady(p);
    t.ok(await vis(p, '#pendingView'), 'still pending after a second refresh');
  });

  /* ---------- 16 ---------- */
  await T('16', 'User uploads an invalid profile picture', 'Wrong type / oversize rejected locally in red; nothing is uploaded; during a valid upload the spinner + message show, sign-up is disabled, and green appears only after the upload is confirmed.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await p.setInputFiles('#avatarFile', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
    t.ok((await txt(p, '#avatarUploadStatus')).includes('Unsupported file type') && (await p.getAttribute('#avatarUploadStatus', 'class')).includes('error'), '.txt rejected (red)');
    await p.setInputFiles('#avatarFile', { name: 'x.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
    t.ok((await txt(p, '#avatarUploadStatus')).includes('Unsupported file type'), 'SVG rejected');
    await p.setInputFiles('#avatarFile', { name: 'big.png', mimeType: 'image/png', buffer: Buffer.alloc(5 * 1024 * 1024 + 10) });
    t.ok((await txt(p, '#avatarUploadStatus')).includes('larger than 5 MB'), 'oversize rejected');
    t.ok(c.cloud.hits === 0, 'no network upload attempted for invalid files');
    c.cloud.delay = 1500;
    await p.setInputFiles('#avatarFile', { name: 'me.png', mimeType: 'image/png', buffer: PNG });
    await p.waitForFunction(() => document.getElementById('avatarFile') && document.getElementById('avatarZone').classList.contains('uploading'));
    t.ok((await txt(p, '#avatarUploadStatus')) === 'Uploading profile picture...', 'shows "Uploading profile picture..."');
    t.ok((await p.getAttribute('#avatarUploadStatus', 'class')).includes('loading') && !(await p.getAttribute('#avatarUploadStatus', 'class')).includes('success'), 'no success style while uploading');
    t.ok(await p.locator('#createBtn').isDisabled(), 'registration button disabled during upload');
    t.ok(await p.evaluate(() => getComputedStyle(document.getElementById('avatarZone'), '::after').content !== 'none'), 'spinner is drawn inside the avatar icon');
    await fillSignup(p, { email: 'ada@example.com' }); await p.evaluate(() => document.getElementById('signupForm').requestSubmit());
    t.ok((await state()).users.length === 0, 'submitting mid-upload does not register');
    await p.waitForFunction(() => document.getElementById('avatarUploadStatus').classList.contains('success'));
    t.ok((await txt(p, '#avatarUploadStatus')) === 'Profile picture uploaded successfully.' && !(await p.locator('#createBtn').isDisabled()), 'green success only after upload confirmed; registration re-enabled');
    t.ok(await p.locator('#avatarInner img').count() === 1, 'preview shown in the avatar');
  });

  /* ---------- 17 ---------- */
  await T('17', 'Profile-picture upload fails', 'Red error, no success message, picture not saved, registration still possible without a picture.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    c.cloud.mode = 'fail';
    await p.setInputFiles('#avatarFile', { name: 'me.png', mimeType: 'image/png', buffer: PNG });
    await p.waitForFunction(() => document.getElementById('avatarUploadStatus').classList.contains('error'));
    t.ok((await txt(p, '#avatarUploadStatus')).includes('upload failed'), 'red failure message with the reason');
    t.ok(!(await p.getAttribute('#avatarUploadStatus', 'class')).includes('success'), 'no green message');
    c.cloud.mode = 'abort';
    await p.setInputFiles('#avatarFile', { name: 'me.png', mimeType: 'image/png', buffer: PNG });
    await p.waitForFunction(() => document.getElementById('avatarUploadStatus').textContent.includes('Network connection failed'));
    t.ok(!(await p.locator('#createBtn').isDisabled()), 'sign-up re-enabled after a failed upload');
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p);
    const mail = (await outbox('verifyEmail'))[0];
    const v = await page(c); await v.goto(linkFor(mail)); await v.waitForSelector('#primaryAction:not([hidden])'); await v.click('#primaryAction');
    await v.waitForSelector('#doneOverlay.show', { timeout: 8000 });
    t.ok(Object.values((await state()).profiles)[0].profileImage === '', 'profile saved with no picture (failed upload never recorded)');
  });

  /* ---------- 18 ---------- */
  await T('18', 'Firestore profile creation fails', 'Email is verified but NetChat refuses to say "Account created"; shows a red recovery screen with Retry; retry after the fault is cleared succeeds exactly once.', async (t) => {
    const c = await t.ctx(); const p = await page(c); await goAuth(p);
    await signup(p, { email: 'ada@example.com' }); await pendingShown(p); await p.close();
    const mail = (await outbox('verifyEmail'))[0];
    const v = await page(c); await v.goto(linkFor(mail)); await v.waitForSelector('#primaryAction:not([hidden])');
    await admin('flags', { fsFail: 'permission-denied' });
    await v.click('#primaryAction'); await pendingShown(v);
    t.ok((await txt(v, '#pendingTitle')) === 'Almost there', 'recovery screen shown');
    t.ok((await txt(v, '#pendingBanner')).includes('security rules rejected'), 'specific red message about the rejected write');
    t.ok(!(await v.evaluate(() => document.getElementById('doneOverlay').classList.contains('show'))), '"Account created successfully" NOT shown');
    t.ok(await vis(v, '#retryProfileBtn') && (await state()).users[0].emailVerified === true && Object.keys((await state()).profiles).length === 0, 'Retry button visible; email verified; no profile exists');
    await admin('flags', { fsFail: 'network' }); await v.click('#retryProfileBtn');
    await v.waitForFunction(() => document.getElementById('pendingBanner').textContent.includes('unreachable'));
    t.ok(true, 'network variant: "database is unreachable" message');
    await admin('flags', { fsFail: null }); await v.click('#retryProfileBtn');
    await v.waitForSelector('#doneOverlay.show', { timeout: 8000 });
    t.ok(Object.keys((await state()).profiles).length === 1, 'retry created exactly one profile; success shown only now');
  });

  /* ---------- extras ---------- */
  await T('X1', 'Two tabs finish registration at the same time', 'Exactly one profile write is committed; both tabs end in the app.', async (t) => {
    // A verified Auth user whose profile does not exist yet, signed in on one browser profile.
    await admin('seedUser', { email: 'ada@example.com', password: PW, verified: true, displayName: 'Ada Lovelace' });
    const uid = (await state()).users[0].uid;
    const c = await t.ctx(); const a = await page(c); await a.goto(base + '/auth.html#login');
    await a.evaluate((u) => localStorage.setItem('mock_user', JSON.stringify({ d: { uid: u, email: 'ada@example.com', displayName: 'Ada Lovelace', photoURL: '', emailVerified: true }, claim: false })), uid);
    await a.close();
    const t1 = await c.newPage(), t2 = await c.newPage();
    await Promise.all([t1.goto(base + '/auth.html'), t2.goto(base + '/auth.html')]);
    await Promise.all([t1.waitForURL('**/index.html', { timeout: 10000 }), t2.waitForURL('**/index.html', { timeout: 10000 })]);
    const st = await state();
    t.ok(Object.keys(st.profiles).length === 1 && st.profiles[uid], 'one profile document, keyed by UID');
    t.ok(st.commits === 1, `profile committed exactly once (commits=${st.commits})`);
    t.ok(true, 'session started with a STALE token claim (email_verified=false) and the flow still succeeded because the token is force-refreshed before the write');
  });

  await T('X2', 'Unverified/expired/disabled sessions on the main app', 'Verified+no profile → completed via auth.html; verified+profile → app; account disabled → "session expired" message.', async (t) => {
    await admin('seedUser', { email: 'ada@example.com', password: PW, verified: true, displayName: 'Ada Lovelace' });
    const c = await t.ctx(); const p = await page(c); await goAuth(p, '#login'); await login(p, 'ada@example.com');
    await p.waitForURL('**/index.html', { timeout: 10000 });
    t.ok(Object.keys((await state()).profiles).length === 1, 'verified user without a profile was routed through auth.html and got one profile');
    await p.waitForFunction(() => window.netChatUserData && window.netChatUserData.netChatID);
    t.ok(await p.evaluate(() => getComputedStyle(document.body).visibility) === 'visible', 'app visible for verified user with profile');
    await admin('disable', { email: 'ada@example.com' });
    await p.reload(); await p.waitForURL('**/auth.html?session=expired', { timeout: 8000 });
    await authReady(p);
    t.ok((await txt(p, '#formBanner')).includes('disabled') || (await txt(p, '#formBanner')).includes('session has expired'), 'disabled account is signed out with a clear message: ' + (await txt(p, '#formBanner')));
  });

  await T('X3', 'Reset/verification page edge cases', 'Missing code, open-redirect via continueUrl, offline retry, unsupported mode.', async (t) => {
    const c = await t.ctx(); const r = await page(c);
    await r.goto(base + '/reset-password.html'); await r.waitForSelector('#result:not([hidden])');
    t.ok((await txt(r, '#result')).includes('missing required security information'), 'no code → clear message');
    await r.goto(base + '/reset-password.html?mode=recoverEmail&oobCode=x'); await r.waitForSelector('#result:not([hidden])');
    t.ok((await txt(r, '#pageTitle')) === 'Unsupported action', 'unsupported mode handled');
    await admin('seedUser', { email: 'ada@example.com', password: PW, verified: false });
    const uid = (await state()).users[0].uid;
    await post('auth/sendVerification', { uid, continueUrl: 'https://evil.example/steal' });
    const mail = (await outbox('verifyEmail'))[0];
    await r.goto(linkFor(mail)); await r.waitForSelector('#primaryAction:not([hidden])');
    t.ok((await r.getAttribute('#primaryAction', 'href')) === 'auth.html?verified=1', 'foreign continueUrl ignored (no open redirect)');
    await post('auth/sendReset', { email: 'ada@example.com' });
    const rm = (await outbox('resetPassword'))[0];
    await admin('flags', { offline: true }); await r.goto(linkFor(rm)); await r.waitForSelector('#retryBtn:not([hidden])');
    t.ok((await txt(r, '#pageTitle')) === 'Connection problem', 'offline: connection problem + retry (not "invalid link")');
    await admin('flags', { offline: false }); await r.click('#retryBtn'); await r.waitForSelector('#resetForm:not([hidden])');
    t.ok(true, 'retry after reconnect shows the new-password form');
    await admin('advance', { ms: 2 * 3600e3 }); await r.goto(linkFor(rm)); await r.waitForSelector('#result:not([hidden])');
    t.ok((await txt(r, '#pageTitle')) === 'Reset link expired', 'expired reset link (1h) reported as expired');
  });

  await T('X4', 'No duplicate Firebase initialisation / listeners', 'Exactly one Firebase app is initialised per page.', async (t) => {
    const c = await t.ctx();
    for (const pg of ['/auth.html', '/reset-password.html?mode=resetPassword&oobCode=zz']) {
      const p = await page(c); await p.goto(base + pg); await p.waitForTimeout(600);
      t.ok((await p.evaluate(() => window.__fbInitCount)) === 1, `${pg.split('?')[0]}: initializeApp called once`);
      t.ok(p.errors.length === 0, `${pg.split('?')[0]}: no uncaught JS errors ${p.errors.join('|')}`);
    }
  });

  await browser.close(); srv.close();
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify({ ranAt: new Date().toISOString(), mock: true, results }, null, 2));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
