const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 360, height: 740 } });
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('file:///tmp/pt/invite.html');
  const ok = (c, t) => { console.log(c ? 'ok  ' : 'FAIL', t); if (!c) process.exitCode = 1; };
  await p.evaluate(() => __open()); await p.waitForSelector('.nxi-row');
  ok(await p.locator('.nxi-row').count() === 3, 'only real ACCEPTED contacts listed (pending excluded)');
  ok(await p.locator('.nxi-row.is-invited').count() === 1, 'already-invited contact is marked and not selectable');
  ok((await p.locator('.nxi-count').textContent()) === '0 contacts selected', 'counter starts at 0'); ok(await p.locator('[data-send]').isDisabled(), 'send disabled with none selected');
  await p.locator('[data-all]').click(); ok((await p.locator('.nxi-count').textContent()) === '2 contacts selected', 'Select all selects every selectable contact');
  ok((await p.locator('[data-all]').textContent()) === 'Deselect all', 'toggle label becomes Deselect all');
  await p.locator('[data-all]').click(); ok((await p.locator('.nxi-count').textContent()) === '0 contacts selected', 'Deselect all clears');
  await p.locator('.nxi-row:nth-child(1)').click(); ok((await p.locator('.nxi-count').textContent()) === '1 contact selected', 'individual select, singular wording');
  ok((await p.locator('[data-send]').textContent()).includes('Send to 1'), 'send button shows number');
  await p.locator('.nxi-row:nth-child(1)').click(); ok((await p.locator('.nxi-count').textContent()) === '0 contacts selected', 'individual deselect');
  await p.locator('.nxi-row:nth-child(2)').click(); // select Bayo only
  await p.locator('[data-send]').click(); await p.waitForTimeout(200);
  const bt = await p.evaluate(() => window.__batches); ok(bt.length === 1, 'exactly one invitation sent (only the selected contact)');
  const [inbox, sent] = bt[0]; ok(inbox[0] === 'systemInbox/B/items/invite_U1', 'delivered to B inbox with deterministic duplicate-proof id');
  ok(inbox[1].type === 'invitation' && inbox[1].fromUid === 'U1', 'marked as invitation from me');
  ok(inbox[1].body.includes('https://netvera001.github.io/NetChat-/index.html?ref=NC11003325615') && inbox[1].body.startsWith("You're invited to join NetChat!") && inbox[1].body.endsWith('We look forward to connecting with you on NetChat.'), 'exact wording with MY link (NetChat ID) inserted');
  ok(sent[0] === 'user/U1/sentInvites/B', 'sent record saved for duplicate prevention');
  ok(await p.locator('.nxi-row.is-invited').count() === 2, 'sent contact flips to Invited');
  ok((await p.evaluate(() => __toasts.at(-1))) === 'Invitation sent to 1 contact.', 'success message');
  // failure
  await p.evaluate(() => { window.__failTo = 'A'; }); await p.locator('.nxi-row:not(.is-invited)').click(); await p.locator('[data-send]').click(); await p.waitForTimeout(200);
  ok((await p.evaluate(() => __toasts.at(-1))).startsWith("Couldn't send"), 'failure message when rules refuse');
  ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.nxi-sheet *')].every(e=>e.getBoundingClientRect().right<=innerWidth+1)), 'no horizontal overflow');
  await p.screenshot({ path: '/tmp/pt/invite.png' });
  console.log('errors', errs); await b.close();
})();
