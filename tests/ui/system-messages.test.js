const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 360, height: 740 } });
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  await p.goto('file:///tmp/pt/page.html');
  const ok = (c, t) => { console.log(c ? 'ok  ' : 'FAIL', t); if (!c) process.exitCode = 1; };
  await p.evaluate(() => { netChatSystemItems = [
    { id: 'a', type: 'announcement', title: 'Welcome', body: 'Hello https://netvera001.github.io/NetChat-/', createdAt: { toMillis: () => 3, toDate: () => new Date() }, read: true },
    { id: 'b', type: 'warning', title: 'Warning', body: 'Please follow the rules.', createdAt: { toMillis: () => 2, toDate: () => new Date() }, read: true },
    { id: 'c', type: 'invitation', fromUid: 'U9', title: 'NetChat invitation', body: "You're invited to join NetChat!\n\nRegister here: https://netvera001.github.io/NetChat-/index.html?ref=NC11003325615", createdAt: { toMillis: () => 1, toDate: () => new Date() }, read: true } ]; });
  await p.evaluate(() => renderNetChatSystemItems()); await p.waitForTimeout(100);
  ok(await p.locator('.netchat-system-item').count() === 3, '3 cards rendered');
  ok((await p.locator('.nsm-from-name').textContent()) === 'From Ada Obi', 'invitation shows real sender profile');
  ok((await p.locator('.nsm-body a').count()) >= 1, 'links clickable in message body');
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth); ok(!overflow, 'no horizontal overflow at 360px');
  const yB = await p.locator('[data-id=c]').boundingBox(); 
  await p.locator('[data-id=b] [data-dismiss]').click(); await p.waitForTimeout(60);
  const mid = await p.evaluate(() => { const e = document.querySelector('[data-id=b]'); return { cls: e.classList.contains('nsm-leaving'), op: +getComputedStyle(e).opacity }; });
  ok(mid.cls, 'dismissed card starts leaving immediately');
  await p.waitForTimeout(400);
  ok(await p.locator('[data-id=b]').count() === 0, 'card removed after animation (no reload)');
  ok(await p.locator('[data-id=a]').count() === 1 && await p.locator('[data-id=c]').count() === 1, 'other cards untouched');
  const yC = await p.locator('[data-id=c]').boundingBox(); ok(yC.y < yB.y, 'next card moved up into the space');
  const w = await p.evaluate(() => window.__writes.filter(w => w[1].resolved === true)); ok(w.length === 1 && w[0][0] === 'systemInbox/U1/items/b', 'saved on this user\'s own inbox record only');
  await p.locator('[data-id=b]').count();
  // double click protection
  await p.locator('[data-id=a] [data-dismiss]').dblclick(); await p.waitForTimeout(400);
  const w2 = await p.evaluate(() => window.__writes.filter(w => w[1].resolved === true && w[0].endsWith('/a')).length); ok(w2 === 1, 'double-click saves only once');
  // failure path
  await p.evaluate(() => { window.__fail = true; });
  await p.locator('[data-id=c] [data-dismiss]').click(); await p.waitForTimeout(450);
  ok(await p.locator('[data-id=c]:not(.nsm-leaving)').count() === 1, 'on save failure the card comes back');
  ok(await p.evaluate(() => document.getElementById('ncGlobalToast')?.textContent.includes("Couldn't dismiss")), 'error message shown');
  // snapshot-style rerender does not rebuild existing cards
  await p.evaluate(() => { window.__mark = document.querySelector('[data-id=c]'); window.__mark.dataset.keep = '1'; }); await p.evaluate(() => renderNetChatSystemItems()); await p.waitForTimeout(80);
  ok(await p.evaluate(() => document.querySelector('[data-id=c]').dataset.keep === '1'), 'refresh keeps existing cards (no list reload)');
  // dismiss all -> empty state
  await p.evaluate(() => { window.__fail = false; });
  await p.locator('[data-id=c] [data-dismiss]').click(); await p.waitForTimeout(450);
  ok(await p.locator('.netchat-system-empty').count() === 1, 'empty state after last dismissal');
  await p.screenshot({ path: '/tmp/pt/shot.png' });
  console.log('errors:', errs.filter(e => !/favicon|net::ERR/.test(e)));
  await b.close();
})();
