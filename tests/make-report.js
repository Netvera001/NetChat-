const fs = require('fs'), path = require('path');
const { results, ranAt } = JSON.parse(fs.readFileSync(path.join(__dirname, 'results.json'), 'utf8'));
const remaining = {
  '1': 'Real delivery of the Firebase e-mail to Gmail was not tested (see "Not covered").',
  '5': 'Real Firebase `applyActionCode` and a real Gmail click-through are manual checks M1–M3.',
  '2': 'None found in the mocked run. Firebase\'s own `auth/invalid-email` path is mapped but only exercised by the real service.',
  '3': 'With Firebase e-mail-enumeration protection ON the real service may answer sign-up differently from the mock for unverified duplicates; verify manually (M5).',
  '4/11': 'Legacy accounts that were created before verification existed and never verified are locked out (the pre-existing rules already required email_verified).',
  '6': 'The mock simulates "network down" by failing back-end calls; a real airplane-mode test on a phone is still advisable (M6).',
  '7': 'Real Firebase verification links live 3 days by default; "hours later" is simulated by clock advance.',
  '8': 'Firebase\'s real sending limits are not published and may trigger sooner/later than the mock.',
  '9': 'Expiry is simulated; real expiry window is set by Firebase.',
  '10': 'Firebase does not distinguish "used" from "invalid"; NetChat reports both honestly and only says "already verified" if the signed-in user is confirmed verified.',
  '12/13': 'Real Firebase e-mail-enumeration protection hides unknown e-mails: NetChat then cannot say "No account exists" (see Configuration Guide §6). The Console template/action-URL must be set (M2).',
  '14': 'Works only because name/photo are copied into Firebase Auth displayName/photoURL at registration; a failure of that call falls back to the e-mail prefix as the display name.',
  '15': '—',
  '16': 'Real Cloudinary behaviour (preset restrictions) not tested.',
  '17': 'Abandoned uploads cannot be deleted from a static site except via Cloudinary\'s 10-minute delete token (best effort). A signed backend is the robust fix.',
  '18': 'Real Security-Rules rejection is simulated by the mock back-end; run `tests/firestore-rules.test.js` in the emulator (M4).',
  'X1': 'Relies on Web Locks + a Firestore transaction; verified in Chromium only.',
  'X2': '—', 'X3': '—', 'X4': 'Duplicate event listeners were removed by design (single delegated handlers); only init count and uncaught errors are measured.'
};
let md = `# NetChat authentication — testing report\n\nRun: ${ranAt}  \nHarness: \`node tests/run-tests.js\` — the **real** NetChat pages in headless Chromium with a **mock** Firebase SDK + back-end and a mock Cloudinary endpoint.\n\n> **Read this first.** A "Pass" below means NetChat's own logic, screens and redirects behave as specified against a simulated Firebase. It does **not** mean Google sent a real e-mail, that the Firebase Console is configured, or that the published Security Rules behave as intended. Those items are listed under *Not covered* and have **not** been executed.\n\n`;
const failed = results.filter((r) => !r.pass).length;
md += `**Result: ${results.length - failed} / ${results.length} scenarios passed in the mocked environment.**\n\n`;
md += `Scenario numbers match the 18-item list in the brief (4 and 11, 12 and 13 share a flow). X1–X4 are extra scenarios.\n\n| # | Scenario | Pass? |\n|---|---|---|\n`;
for (const r of results) md += `| ${r.id} | ${r.name} | ${r.pass ? 'PASS' : '**FAIL**'} |\n`;
md += '\n## Details\n';
for (const r of results) {
  md += `\n### ${r.id} — ${r.name}\n**Expected:** ${r.expected}\n\n**Actual (observed assertions):**\n${r.actual.map((a) => '- ' + a).join('\n')}\n\n**Result:** ${r.pass ? 'PASS' : 'FAIL'}  \n**Remaining problem:** ${remaining[r.id] || '—'}\n`;
}
md += `
## Mutation check (does the suite actually detect bugs?)
Two defects were injected on purpose and the suite was re-run: (a) removing the forced ID-token refresh before the profile write, (b) removing the \`emailVerified\` gate in \`script.js\`. Six scenarios (5, 4/11, 7, 17, 18, X1) failed as they should; the original code was then restored and all scenarios passed again.

## Not covered — NOT executed (do these before you announce the release)
| ID | Check | Why it could not be run here |
|---|---|---|
| M1 | Register with a real Gmail address; confirm the e-mail arrives (check spam), has the NetChat sender/subject, and the button opens \`https://netvera001.github.io/NetChat-/reset-password.html?mode=verifyEmail…\` | No access to Firebase/Gmail |
| M2 | Console template + custom action URL for BOTH templates (Configuration Guide §3–4) | Cloud console cannot be changed from code |
| M3 | Tap **Continue to NetChat** on a phone, confirm the app opens and "Account created successfully" appears | Needs real device/session |
| M4 | Publish rules, then run \`tests/firestore-rules.test.js\` in the Firebase Emulator and smoke-test chat, groups, statuses, calls, communities with two verified accounts | Emulator/network not available |
| M5 | With e-mail-enumeration protection ON vs OFF, check the wording of login/forgot-password errors | Depends on your project setting |
| M6 | Airplane-mode test during registration on a real phone | Simulated only |
| M7 | Cloudinary: confirm the unsigned preset \`My_NetChat_profile\` accepts the upload and (optionally) has "Return delete token" enabled | Third-party account |
| M8 | Regression-test the existing messaging features (send/receive, groups, statuses, calls, Vera) with a verified account | Mock back-end only supports the auth/profile paths; the main app was only loaded far enough to prove the gate |
`;
fs.writeFileSync(path.join(__dirname, '..', 'TESTING-REPORT.md'), md);
console.log('TESTING-REPORT.md written');
