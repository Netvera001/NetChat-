/*
 * Browser tests for the Settings suite (settings-suite.js + the menu.js hook) with a FAKE in-memory Firebase
 * (tests/fake-firebase.js). They prove the UI logic: saves, persistence, privacy writes, archive list, starred,
 * export, storage maths/deletion flow, quota, auto-download gating, cache clearing, help/support, password flow.
 * They do NOT prove Firestore security rules (see firestore-rules.test.js) or real Firebase/Cloudinary behaviour.
 * Run: node tests/settings-suite.test.js     (needs Node 18+ and Playwright's Chromium)
 */
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const fake = require('./fake-firebase');
const ROOT = path.join(__dirname, '..');
const results = [];

function harnessHtml() {
  const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const a = idx.indexOf('<section class="settings-page"'), b = idx.indexOf('id="nxToast"');
  const end = idx.indexOf('</div>', b) + 6;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="css/material-icons.css"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="settings-suite.css"></head><body>
<button id="chatsNavBtn"></button><div id="chatMessagesBody"></div><div id="menuPop"></div>
${idx.slice(a, end)}
<script>
window.__store = new Map(); window.__listeners = []; window.__password = 'Passw0rd1'; window.__opened = null;
window.netChatAuthUser = { uid: 'u1', email: 'ada@example.com', emailVerified: true, metadata: { creationTime: 'Mon, 01 Jan 2026 10:00:00 GMT', lastSignInTime: 'Sat, 21 Nov 2026 10:00:00 GMT' }, providerData: [{ providerId: 'password' }] };
window.netChatAuth = { currentUser: window.netChatAuthUser }; window.netChatDB = {}; window.netChatFirebaseApp = {};
window.netChatUserData = { uid: 'u1', userFullname: 'Ada Lovelace', netChatID: 'NC-ADA00001', about: 'Hello', signature: '', profileImage: '', privacy: { lastSeen: 'Everyone', pfp: 'Everyone', readReceipts: true, typing: true, grpInv: 'Everyone' } };
window.netChatUserReady = Promise.resolve(window.netChatUserData);
window.netChatGetSenderProfile = async (uid) => ({ uid, userFullname: { u2: 'Bob', u3: 'Cy' }[uid] || 'NetChat User', profileImage: '', netChatID: 'NC-' + uid });
window.netChatOpenConversation = async (t, id) => { window.__opened = { t, id }; return true; };
window.netChatStopTyping = () => { window.__stopTyping = true; };
window.netChatPlaySound = () => {}; window.signOut = async () => {};
</script>
<script src="menu.js"></script><script src="settings-suite.js"></script></body></html>`;
}
function serve() {
  return new Promise((res) => {
    const srv = http.createServer((req, rsp) => {
      const u = decodeURIComponent(req.url.split('?')[0]);
      if (u === '/__harness.html') { rsp.setHeader('content-type', 'text/html'); return rsp.end(harnessHtml()); }
      const f = path.join(ROOT, u); if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { rsp.statusCode = 404; return rsp.end(); }
      const ext = path.extname(f); rsp.setHeader('content-type', { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.png': 'image/png' }[ext] || 'application/octet-stream'); rsp.end(fs.readFileSync(f));
    }).listen(0, () => res({ srv, base: 'http://127.0.0.1:' + srv.address().port }));
  });
}
const T = (n) => (ok, msg) => { results.push({ test: n, ok: !!ok, msg }); console.log((ok ? '  ok   ' : '  FAIL ') + n + ' - ' + msg); };

(async () => {
  const { srv, base } = await serve();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: [] });
  await ctx.route('https://www.gstatic.com/firebasejs/**', (r) => { const n = r.request().url().split('/').pop().split('?')[0]; return fake[n] ? r.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: fake[n] }) : r.fulfill({ status: 404, body: '' }); });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)(?!www\.gstatic\.com\/firebasejs).*/, (r) => r.abort());
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + '/__harness.html'); await page.waitForFunction(() => window.NXSuite && window.NXSuite.open);
  const now = Date.now();
  const seed = () => page.evaluate((now) => {
    const S = window.__store, ts = (ms) => ({ __ts: ms });
    S.set('user/u1', { ...window.netChatUserData }); S.set('user/u2', { userFullname: 'Bob', netChatID: 'NC-U2' });
    S.set('chats/c1', { participants: ['u1', 'u2'], lastMessage: 'see you', lastMessageAt: ts(now), unreadCount: { u1: 3, u2: 0 } });
    S.set('chats/g1', { participants: ['u1', 'u2', 'u3'], isGroup: true, groupName: 'Team', lastMessage: 'hi all', lastMessageAt: ts(now - 1000), unreadCount: { u1: 0 } });
    S.set('chats/c1/messages/m1', { senderId: 'u1', text: 'photo', timestamp: ts(now - 5000), media: [{ resourceType: 'image', url: 'https://res.cloudinary.com/x/image/upload/a.jpg', publicId: 'a', bytes: 5242880, fileName: 'a.jpg' }, { resourceType: 'video', url: 'https://x/v.mp4', publicId: 'v', bytes: 10485760 }], status: 'read' });
    S.set('chats/c1/messages/m2', { senderId: 'u2', text: 'their doc', timestamp: ts(now - 4000), media: [{ resourceType: 'document', url: 'https://x/d.pdf', publicId: 'd', bytes: 1048576, fileName: 'd.pdf' }, { resourceType: 'audio', url: 'https://x/a.mp3', publicId: 'au', bytes: 2097152 }], stars: { u1: true } });
    S.set('chats/c1/messages/m3', { senderId: 'u2', text: 'no size', timestamp: ts(now - 3000), media: [{ resourceType: 'image', url: 'https://x/n.jpg', publicId: 'n' }] });
    S.set('chats/c1/messages/m4', { senderId: 'u1', text: 'plain', timestamp: ts(now - 2000) });
    S.set('chats/g1/messages/m5', { senderId: 'u3', text: 'group starred', timestamp: ts(now - 1500), stars: { u1: true } });
    S.set('user/u1/blockedUsers/u3', { uid: 'u3', userFullname: 'Cy', blockedAt: ts(now) });
    S.set('user/u1/archivedChats/g1', { chatId: 'g1', archivedAt: ts(now) });
    window.__functions = { deleteAttachments: async ({ items }) => ({ results: items.map((i) => ({ ...i, ok: true, bytes: i.publicId === 'a' ? 5242880 : 10485760 })) }) };
  }, now);
  await seed();
  const openSec = async (id, label = '') => { await page.evaluate(([i, l]) => { document.getElementById('settingsPage').classList.add('open'); window.NXSuite.open(i, l); }, [id, label]); await page.waitForSelector('#subBody .ss-wrap:not(:has(.ss-skel))', { timeout: 5000 }); };
  const tap = async (sel) => { await page.waitForSelector(sel, { state: 'attached' }); await page.evaluate((x) => document.querySelector(x).click(), sel); await page.waitForTimeout(60); };
  const text = (sel) => page.locator(sel).first().innerText();
  const doc = (p) => page.evaluate((p) => { const d = window.__store.get(p); return d ? JSON.parse(JSON.stringify(d)) : null; }, p);
  const go = async (view) => { await page.evaluate((v) => document.querySelector(`[data-go="${v}"]`)?.click(), view); await page.waitForTimeout(250); };
  const t = T('routing'); await page.evaluate(() => { document.getElementById('settingsPage').classList.add('open'); document.querySelector('button[data-sub="privacy"]').click(); }); await page.waitForSelector('.ss-seg'); t(await page.evaluate(() => window.NXSuite.active && document.getElementById('subPage').classList.contains('open')), 'clicking a Settings row opens the suite page via menu.js');

  /* ---- profile ---- */
  let t1 = T('profile'); await openSec('profile'); t1((await text('.ss-profile h2')) === 'Ada Lovelace', 'shows name'); t1((await text('.ss-id')).includes('NC-ADA00001'), 'shows NetChat ID');
  await go('profile.edit'); await page.fill('input[name=name]', 'Ada King'); await page.fill('textarea[name=about]', 'Mathematician'); await page.fill('input[name=signature]', 'Poetical science');
  await tap('form button[type=submit]'); await page.waitForSelector('.ss-profile');
  const u = await doc('user/u1'); t1(u.userFullname === 'Ada King' && u.about === 'Mathematician' && u.signature === 'Poetical science', 'name/about/signature saved to user doc'); t1(u.netChatID === 'NC-ADA00001', 'NetChat ID preserved'); t1((await text('.ss-profile h2')) === 'Ada King', 'profile view refreshed');
  await go('profile.edit'); await page.fill('input[name=name]', 'A'); await tap('form button[type=submit]'); t1((await text('.ss-msg')).includes('at least 2'), 'invalid name rejected'); 
  /* ---- account / password ---- */
  let t2 = T('account'); await openSec('account', 'Account Information'); t2((await text('.ss-card')).includes('ada@example.com'), 'shows registered email');
  await openSec('account', 'Change Password'); await page.fill('input[name=cur]', 'wrong'); await page.fill('input[name=new]', 'NewPassw0rd'); await page.fill('input[name=conf]', 'NewPassw0rd'); await tap('button[type=submit]'); await page.waitForTimeout(200);
  t2((await text('.ss-msg')).includes('incorrect'), 'wrong current password → clear error');
  await page.fill('input[name=cur]', 'Passw0rd1'); await page.fill('input[name=new]', 'short'); await page.fill('input[name=conf]', 'short'); await tap('button[type=submit]'); t2((await text('.ss-msg')).includes('8 characters'), 'weak password rejected before calling Firebase');
  await page.fill('input[name=new]', 'NewPassw0rd'); await page.fill('input[name=conf]', 'Different1'); await tap('button[type=submit]'); t2((await text('.ss-msg')).includes("don't match"), 'mismatched confirmation rejected');
  await page.fill('input[name=conf]', 'NewPassw0rd'); await tap('button[type=submit]'); await page.waitForTimeout(300);
  t2((await text('.ss-msg')).includes('Password updated'), 'password changed after re-authentication'); t2(await page.evaluate(() => window.__password === 'NewPassw0rd' && window.__authCalls[0][0] === 'reauth'), 'reauthenticated before updatePassword');
  t2(await page.evaluate(() => !JSON.stringify([...window.__store.values()]).includes('NewPassw0rd') && !JSON.stringify(localStorage).includes('NewPassw0rd')), 'password never stored in Firestore or localStorage');
  await openSec('account', 'Security & Sessions'); await page.evaluate(() => { window.__functions.signOutEverywhere = async () => ({ ok: 1 }); document.getElementById('logoutConfirm').addEventListener('click', (e) => { e.stopImmediatePropagation(); window.__loggedOut = true; }, true); });
  await tap('#ssOutAll'); await tap('.ss-dialog [data-yes]'); await page.waitForTimeout(1300); t2(await page.evaluate(() => window.__fnCalls.some((c) => c[0] === 'signOutEverywhere') && window.__loggedOut), 'sign out everywhere calls the Cloud Function then the existing logout');
  /* ---- privacy ---- */
  let t3 = T('privacy'); await openSec('privacy');
  await tap('[data-ch="lastSeen"][data-v="Contacts"]'); await tap('[data-ch="pfp"][data-v="Nobody"]'); await tap('[data-ch="grpInv"][data-v="Contacts"]'); await page.waitForTimeout(200);
  let pv = (await doc('user/u1')).privacy; t3(pv.lastSeen === 'Contacts' && pv.pfp === 'Nobody' && pv.grpInv === 'Contacts', 'last seen / photo / group invitations saved to Firestore');
  await page.evaluate(() => document.querySelector('[data-sw="typing"]').click()); await page.evaluate(() => document.querySelector('[data-sw="readReceipts"]').click()); await page.waitForTimeout(200);
  pv = (await doc('user/u1')).privacy; t3(pv.typing === false && pv.readReceipts === false, 'typing + read receipts toggles saved'); t3(await page.evaluate(() => window.netChatUserData.privacy.typing === false && window.__stopTyping === true), 'turning typing off stops any live typing broadcast and updates live state');
  await page.evaluate(() => { window.__deny = (p) => p === 'user/u1'; }); await tap('[data-ch="lastSeen"][data-v="Nobody"]'); await page.waitForTimeout(250); t3(await page.evaluate(() => document.querySelector('[data-ch="lastSeen"][data-v="Contacts"]').classList.contains('on')), 'failed save rolls the control back'); await page.evaluate(() => { window.__deny = null; });
  await go('privacy.blocked'); await page.waitForSelector('[data-unblock]'); t3((await text('.ss-list')).includes('Cy'), 'blocked list shows real blocked account');
  await tap('[data-unblock="u3"]'); await page.waitForTimeout(300); t3((await doc('user/u1/blockedUsers/u3')) === null, 'unblock deletes the Firestore block doc');
  await page.fill('#ssBlockForm input', 'NC-U2'); await tap('#ssBlockForm button'); await page.waitForTimeout(300); t3((await doc('user/u1/blockedUsers/u2'))?.uid === 'u2', 'block by NetChat ID writes the block doc');
  /* ---- chats: settings, wallpaper, archive, starred, export ---- */
  let t4 = T('chats'); await openSec('chats', 'Chat Settings'); await page.evaluate(() => document.querySelector('[data-sw="enterSend"]').click()); await page.waitForTimeout(150);
  t4(await page.evaluate(() => localStorage.getItem('nx:enterSend') === 'false') && (await doc('user/u1')).settings.enterSend === false, 'Enter-key setting saved locally and to account');
  await openSec('chats', 'Chat Wallpaper'); await tap('.ss-tile[data-w="dusk"]'); await tap('#ssWallApply'); await page.waitForTimeout(250);
  t4((await doc('user/u1')).settings.wallpaper === 'dusk' && await page.evaluate(() => document.documentElement.dataset.nxWallpaper === 'on' && getComputedStyle(document.documentElement).getPropertyValue('--nx-wallpaper').includes('gradient')), 'wallpaper saved + applied');
  await page.reload(); await page.waitForFunction(() => window.NXSuite); t4(await page.evaluate(() => document.documentElement.dataset.nxWallpaper === 'on'), 'wallpaper survives restart (reload)');
  await seed();
  await openSec('chats', 'Archived Chats'); await page.waitForSelector('.ss-chat'); t4((await text('.ss-chat')).includes('Team'), 'archived list shows the archived group (and not the unarchived chat)'); t4(!(await text('#ssArch')).includes('Bob'), 'unarchived chats are not in the archived list');
  await tap('[data-open="g1"]'); await page.waitForTimeout(300); t4(await page.evaluate(() => window.__opened && window.__opened.id === 'g1' && window.__opened.t.isGroup === true), 'archived chat can be opened (conversation opens)');
  t4((await doc('user/u1/archivedChats/g1')) !== null, 'opening an archived chat does not un-archive it');
  await page.evaluate(() => { const c = window.__store.get('chats/g1'); c.lastMessage = 'new msg'; c.unreadCount.u1 = 4; document.querySelector('#subBack'); }); 
  await page.evaluate(() => { document.getElementById('settingsPage').classList.add('open'); window.NXSuite.open('chats', 'Archived Chats'); }); await page.waitForSelector('.ss-badge.count'); t4((await text('.ss-badge.count')) === '4' && (await text('.ss-chat')).includes('new msg'), 'a new message in an archived chat keeps it archived and shows the unread count');
  await tap('[data-restore="g1"]'); await page.waitForTimeout(300); t4((await doc('user/u1/archivedChats/g1')) === null, 'restore removes the archive marker'); t4((await doc('chats/g1')).participants.length === 3, 'archive/restore never touches the chat or its participants');
  await page.evaluate(() => window.__store.set('user/u1/archivedChats/c1', { chatId: 'c1', archivedAt: { __ts: Date.now() } })); await page.evaluate(() => { document.getElementById('settingsPage').classList.add('open'); window.NXSuite.open('chats', 'Archived Chats'); }); await page.waitForSelector('.ss-chat'); t4((await text('.ss-chat')).includes('Bob'), 'archived private chat listed with the other person\'s name');
  await openSec('starred'); await page.waitForSelector('.ss-star'); const stars = await page.locator('.ss-star').count(); t4(stars === 2, 'starred screen lists starred messages across chats (' + stars + ')'); t4((await text('#ssStar')).includes('group starred') && (await text('#ssStar')).includes('Team'), 'shows message text and original conversation name');
  await tap('[data-open="g1"]'); await page.waitForTimeout(300); t4(await page.evaluate(() => window.__opened.id === 'g1'), 'can open the original conversation');
  await page.evaluate(() => { document.getElementById('settingsPage').classList.add('open'); window.NXSuite.open('starred', ''); }); await page.waitForSelector('.ss-star'); await tap('[data-unstar="g1|m5"]'); await page.waitForTimeout(400); t4(!(await doc('chats/g1/messages/m5')).stars?.u1, 'unstar removes only my star'); t4(await page.locator('.ss-star').count() === 1, 'list updates live after unstar');
  await openSec('chats', 'Export Chat Data'); const dl = page.waitForEvent('download'); await tap('#ssExport'); const d = await dl; const body = JSON.parse(fs.readFileSync(await d.path(), 'utf8'));
  t4(body.chats.length === 2 && body.chats.find((c) => c.id === 'c1').messages.length >= 4, 'export contains chats + messages'); t4(!JSON.stringify(body).includes('@example.com') && !JSON.stringify(body).includes('password'), 'export has no emails or passwords'); t4(body.chats.find((c) => c.id === 'c1').messages.find((m) => m.id === 'm1').attachments[0].fileName === 'a.jpg', 'attachment metadata included'); t4(body.chats.find((c) => c.id === 'c1').archived === true, 'archived flag exported');
  /* ---- notifications ---- */
  let t5 = T('notifications'); await openSec('notifications'); await page.evaluate(() => document.querySelector('[data-sw="msgNotif"]').click()); await page.evaluate(() => document.querySelector('[data-snd="typing"]').click()); await tap('[data-ch="vibrate"][data-v="Long"]'); await page.waitForTimeout(250);
  const st = (await doc('user/u1')).settings; t5(st.msgNotif === false && st.sounds.typing === true && st.vibrate === 'Long', 'message notifications, sound cues and vibration saved to account'); t5(await page.evaluate(() => JSON.parse(localStorage.getItem('nx:sounds')).typing === true), 'sound cues stored where the sound engine reads them');
  t5(await page.evaluate(() => { let n = 0; navigator.vibrate = (p) => { n = p; window.__vib = p; return true; }; window.dispatchEvent(new CustomEvent('netchat:incoming-message', { detail: { conversationId: 'c1', message: { text: 'x' }, chat: {} } })); return window.__vib === undefined; }), 'with Message notifications OFF an incoming message causes no vibration');
  await page.evaluate(() => { window.NXPrefs.set('msgNotif', true); navigator.vibrate = (p) => { window.__vib = p; return true; }; window.dispatchEvent(new CustomEvent('netchat:incoming-message', { detail: { conversationId: 'c1', message: { text: 'x' }, chat: {} } })); }); t5(await page.evaluate(() => Array.isArray(window.__vib) && window.__vib.length === 3), 'with it ON and vibration = Long an incoming message vibrates long');
  await page.evaluate(() => { window.NXPrefs.set('grpNotif', false); window.__vib = undefined; window.dispatchEvent(new CustomEvent('netchat:incoming-message', { detail: { conversationId: 'g1', message: { text: 'x' }, chat: { isGroup: true } } })); }); t5(await page.evaluate(() => window.__vib === undefined), 'group sound/vibration switch is honoured for group messages');
  /* ---- appearance ---- */
  let t6 = T('appearance'); await openSec('appearance', 'Font Size'); const sizes = {};
  for (const k of ['Small', 'Default', 'Large', 'Extra Large']) { await tap(`[data-font="${k}"]`); await page.waitForTimeout(120); sizes[k] = await page.evaluate(() => parseFloat(document.documentElement.style.fontSize)); }
  t6(sizes.Small === 14 && sizes.Default === 16 && sizes.Large === 18 && sizes['Extra Large'] === 20, 'four font sizes change the root size: ' + JSON.stringify(sizes)); t6((await doc('user/u1')).settings.fontSize === 'Extra Large', 'font size persisted to account'); t6(await page.evaluate(() => document.documentElement.dataset.nxFont === 'Extra Large' && document.documentElement.style.getPropertyValue('--nx-fs') === '20'), 'font attribute + CSS variable set for px-based chat text');
  await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<div class="chat-info"><h3 id="probe">x</h3></div>'); }); t6(await page.evaluate(() => parseFloat(getComputedStyle(document.getElementById('probe')).fontSize) >= 20), 'px-based chat header text actually scales (computed ' + (await page.evaluate(() => getComputedStyle(document.getElementById('probe')).fontSize)) + ')');
  await openSec('appearance', 'Theme'); await tap('[data-theme="aurora"]'); await page.waitForTimeout(200); t6(await page.evaluate(() => document.documentElement.dataset.nxTheme === 'aurora'), 'theme applied'); await tap('[data-theme="midnight"]'); t6(await page.evaluate(() => document.documentElement.dataset.nxTheme === 'midnight' && document.documentElement.style.getPropertyValue('--wa-bg-dark') === '#0b0f17'), 'Midnight Neon preserved/restorable');
  await openSec('appearance', 'Chat Appearance'); await tap('[data-ch="chatBubble"][data-v="Sharp"]'); await tap('[data-out="#0e7490"]'); await page.waitForTimeout(200); t6(await page.evaluate(() => document.documentElement.dataset.nxBubble === 'sharp' && document.documentElement.dataset.nxBout === '1'), 'bubble shape + outgoing colour applied');
  /* ---- storage ---- */
  let t7 = T('storage'); await openSec('storage', 'Calculate Media Usage'); await page.waitForSelector('.ss-meter', { timeout: 6000 }); const big = await text('.ss-big');
  t7(big.includes('5 attachments') && big.includes('18.0 MB'), 'headline "5 attachments · 18.0 MB known": ' + big.replace(/\n/g, ' ')); t7((await text('.ss-card')).length > 0 && (await page.locator('.ss-legend span').count()) === 4, 'meter + four category legend'); t7((await page.locator('.ss-card:has(.ss-note) .ss-note').first().innerText()).length > 0, 'notes present'); t7((await text('body')).includes('1 attachment has no recorded size'), 'unknown-size attachment flagged, not guessed');
  t7(await page.evaluate(() => !!document.body.innerText.match(/not your device/i)), 'clearly says this is not the device free space');
  await tap('[data-cat="image"]'); await page.waitForSelector('.ss-mi'); t7(await page.locator('.ss-mi').count() === 2, 'images category lists images'); t7(await page.locator('.ss-mi.locked').count() === 1, 'received image is locked (only own attachments deletable)');
  await page.evaluate(() => document.querySelector('.ss-mi:not(.locked) input').click()); await page.waitForTimeout(100); await tap('#ssDel'); await page.waitForSelector('.ss-dialog'); t7((await text('.ss-dialog')).includes('messages themselves are kept'), 'confirmation dialog before delete'); await tap('.ss-dialog [data-yes]'); await page.waitForTimeout(500);
  t7(await page.evaluate(() => window.__fnCalls.filter((c) => c[0] === 'deleteAttachments').length === 1), 'deletion goes through the secure Cloud Function'); t7((await text('.ss-msg')).includes('Freed 5.0 MB'), 'freed space reported only after success: ' + (await text('.ss-msg'))); t7(await page.locator('.ss-mi').count() === 1, 'deleted image removed from list');
  await page.evaluate(() => { window.__functions.deleteAttachments = async () => { const e = new Error('x'); e.code = 'functions/not-found'; throw e; }; }); await page.evaluate(() => document.getElementById('subBack').click()); await page.waitForTimeout(300); await tap('[data-cat="video"]'); await page.waitForFunction(() => document.getElementById('subHeadTitle').textContent === 'Videos' && document.querySelector('.ss-mi')); await page.waitForTimeout(200); await page.evaluate(() => document.querySelector('.ss-mi:not(.locked) input').click()); await tap('#ssDel'); await tap('.ss-dialog [data-yes]'); await page.waitForTimeout(400);
  t7((await text('.ss-msg')).includes('Nothing was deleted') && await page.locator('.ss-mi').count() === 1, 'if the function is unavailable nothing is deleted and no space is claimed');
  /* messages untouched */ t7((await doc('chats/c1/messages/m1')) !== null, 'the message document itself is never deleted by the client');
  await page.evaluate(() => document.getElementById('subBack').click()); await page.waitForTimeout(300); await page.fill('#ssQuota', '1'); await tap('#ssQuotaSave'); await page.waitForTimeout(300);
  t7(await page.evaluate(() => window.NXStorage.quotaBytes() === 1048576 && window.NXStorage.checkQuota(2 * 1048576).includes('storage limit')), 'quota saved; upload over the limit is refused with guidance'); t7(await page.evaluate(() => window.NXStorage.checkQuota(1) === '' || window.NXStorage.usedByMe() > 1048576), 'quota check uses real usage');
  await page.fill('#ssQuota', '0'); await tap('#ssQuotaSave'); t7(await page.evaluate(() => window.NXStorage.checkQuota(1e12) === ''), 'no limit by default / when 0');
  /* auto-download */ await openSec('storage', 'Media Auto-Download'); const policies = {};
  await page.evaluate(() => { Object.defineProperty(navigator, 'connection', { value: { type: 'cellular', effectiveType: '4g', saveData: false }, configurable: true }); });
  for (const p of ['All', 'Photos Only', 'Wi-Fi Only', 'Never']) { await tap(`[data-ch="autoDl"][data-v="${p}"]`); policies[p] = await page.evaluate(() => [NXNet.allow('image'), NXNet.allow('video')]); }
  t7(JSON.stringify(policies) === JSON.stringify({ All: [true, true], 'Photos Only': [true, false], 'Wi-Fi Only': [false, false], Never: [false, false] }), 'policy matrix on mobile data: ' + JSON.stringify(policies));
  await page.evaluate(() => { Object.defineProperty(navigator, 'connection', { value: { type: 'wifi' }, configurable: true }); NXPrefs.set('autoDl', 'Wi-Fi Only'); }); t7(await page.evaluate(() => NXNet.allow('video')), 'Wi-Fi Only downloads on Wi-Fi');
  await page.evaluate(() => { Object.defineProperty(navigator, 'connection', { value: undefined, configurable: true }); }); t7(await page.evaluate(() => NXNet.type() === 'unknown' && typeof NXNet.allow('image') === 'boolean'), 'unknown connection type has a defined fallback');
  await page.evaluate(() => { NXPrefs.set('autoDl', 'Never'); document.getElementById('chatMessagesBody').innerHTML = '<div class="chat-media-container"><img class="chat-message-image" src="https://x/n.jpg"></div>'; }); await page.waitForSelector('.ss-dl-gate'); t7(await page.evaluate(() => !document.querySelector('.chat-message-image').getAttribute('src')), 'blocked media is not fetched (src withheld) and shows a tap-to-download button');
  await tap('.ss-dl-gate'); t7(await page.evaluate(() => document.querySelector('.chat-message-image').getAttribute('src') === 'https://x/n.jpg'), 'tapping the placeholder downloads it');
  await openSec('storage', 'Data Usage Mode'); await tap('[data-ch="dataMode"][data-v="Data Saver"]'); await page.evaluate(() => { NXPrefs.set('autoDl', 'All'); }); t7(await page.evaluate(() => NXNet.allow('video') === false && NXNet.allow('image') === true && NXNet.imageUrl('https://res.cloudinary.com/h/image/upload/v1/a.jpg').includes('q_auto:low')), 'Data Saver: no auto video, compressed images'); t7((await doc('user/u1')).settings.dataMode === 'Data Saver', 'data mode persisted');
  /* cache */ await openSec('storage', 'Clear Web Cache'); await page.evaluate(async () => { const c = await caches.open('t1'); await c.put('/a', new Response('1')); await c.put('/b', new Response('2')); localStorage.setItem('keep', 'yes'); }); await page.evaluate(() => { document.getElementById('settingsPage').classList.add('open'); window.NXSuite.open('storage', 'Clear Web Cache'); }); await page.waitForSelector('#ssClear'); await tap('#ssClear'); await page.waitForTimeout(400);
  t7((await text('.ss-msg')).includes('Cleared 2 entries from 1 cache'), 'reports how many entries were cleared: ' + (await text('.ss-msg'))); t7(await page.evaluate(async () => (await caches.keys()).length === 0 && localStorage.getItem('keep') === 'yes' && !!window.netChatAuthUser), 'caches gone; localStorage and sign-in untouched');
  /* ---- help ---- */
  let t8 = T('help'); await openSec('help', 'Help Center'); await page.fill('#ssHelpQ', 'archive'); await page.waitForTimeout(150); t8(await page.locator('.ss-faq').count() >= 1 && (await text('#ssHelpList')).includes('Archived chats'), 'search finds topics'); await page.fill('#ssHelpQ', 'zzzzqq'); t8((await text('#ssHelpList')).includes('No matching topics'), 'empty state when nothing matches');
  await openSec('help', 'Contact NetChat Support'); await tap('form button[type=submit]'); t8((await text('.ss-msg')).includes('subject'), 'validates subject'); await page.fill('input[name=subject]', 'Cannot upload photos'); await page.fill('textarea[name=description]', 'Uploading a photo spins forever on my phone.'); await page.selectOption('select[name=category]', 'storage'); await page.evaluate(() => { window.__deny = (p) => p === 'supportRequests'; }); await tap('form button[type=submit]'); await page.waitForTimeout(250); t8((await text('.ss-msg')).includes("couldn't be sent") && !(await text('#subBody')).includes('Request sent'), 'no confirmation when the write fails'); await page.evaluate(() => { window.__deny = null; });
  await tap('form button[type=submit]'); await page.waitForTimeout(300); const sr = await page.evaluate(() => [...window.__store.entries()].filter(([k]) => k.startsWith('supportRequests/')).map(([, v]) => v)); t8(sr.length === 1 && sr[0].kind === 'support' && sr[0].category === 'storage' && sr[0].uid === 'u1' && sr[0].status === 'open' && sr[0].email === 'ada@example.com' && sr[0].appVersion === '2.4.1', 'support request stored with category/subject/description/uid/email/version'); t8((await text('#subBody')).includes('Request sent'), 'confirmation shown only after success');
  await page.evaluate(() => sessionStorage.clear()); await openSec('help', 'Report a Problem'); await page.fill('input[name=subject]', 'Poll vote fails'); await page.fill('textarea[name=description]', 'Voting on a poll shows an error every time.'); await tap('form button[type=submit]'); await page.waitForTimeout(300); t8((await page.evaluate(() => [...window.__store.values()].filter((v) => v.kind === 'problem').length)) === 1, 'problem report stored as kind=problem');
  /* ---- about ---- */
  let t9 = T('about'); await openSec('about'); t9((await text('.ss-ver')) === 'Version 2.4.1', 'shows v2.4.1 from the single version constant'); t9((await text('.ss-logo')) === 'N', 'logo + name'); await go('about.terms'); t9((await text('.ss-doc')).includes('Acceptable use'), 'terms page'); await page.evaluate(() => { document.getElementById('settingsPage').classList.add('open'); window.NXSuite.open('about', 'Privacy Policy'); }); await page.waitForSelector('.ss-doc'); t9((await text('#subBody')).includes('Owner to confirm'), 'privacy policy flags items the owner must confirm'); 
  /* back navigation */ let tb = T('navigation'); await openSec('privacy', 'Blocked'); await tap('#subBack'); await page.waitForTimeout(250); tb(await page.evaluate(() => document.getElementById('subPage').classList.contains('open') && document.getElementById('subHeadTitle').textContent === 'Privacy'), 'back from a nested view returns to the section, then closes'); await tap('#subBack'); await page.waitForTimeout(300); tb(await page.evaluate(() => !document.getElementById('subPage').classList.contains('open')), 'second back closes the page');
  const t0 = T('runtime'); t0(errors.length === 0, 'no uncaught page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await browser.close(); srv.close();
  const failed = results.filter((r) => !r.ok); console.log(`\n${results.length - failed.length}/${results.length} checks passed`); fs.writeFileSync(path.join(__dirname, 'settings-suite-results.json'), JSON.stringify(results, null, 2)); process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
