# NetChat tests

| File | What it does | Needs |
|---|---|---|
| `run-tests.js` | 20 end-to-end browser scenarios against the REAL NetChat pages with a MOCK Firebase SDK/back-end (`mock-sdk.js`, `mock-server.js`). Writes `results.json`. | Node 18+, `npm i playwright` (+ `npx playwright install chromium`) |
| `make-report.js` | Regenerates `TESTING-REPORT.md` from `results.json`. | Node |
| `firestore-rules.test.js` | Security-rules tests for the Firebase Emulator. **Written, not executed** when this package was produced. | `@firebase/rules-unit-testing`, Firebase CLI |

`node tests/run-tests.js` and `node tests/make-report.js` — then read the "Not covered" section of the report:
mock tests cannot prove real e-mail delivery, console configuration or the behaviour of the published rules.
