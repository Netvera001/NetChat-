/* NetChat — Vera AI launcher (runs on index.html).
 * Vera AI is its own page now (veraai.html). This file is the only Vera code left in NetChat:
 *   1. adds the Vera button to the header, which opens veraai.html;
 *   2. when Vera hands an action back ("open settings", "new group"…) it arrives as ?vera_open=… on index.html —
 *      this opens that screen once NetChat is ready, using the same buttons/functions Vera used before. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const VERA_URL = "veraai.html";

  function addButton() {
    const header = $(".header-actions");
    if (!header || $("#veraHeaderBtn")) return;
    const b = document.createElement("button");
    b.id = "veraHeaderBtn"; b.className = "icon-btn vera-header-btn"; b.setAttribute("aria-label", "Open Vera AI"); b.title = "Vera AI";
    b.innerHTML = `<span class="vera-mini-logo"><img src="vera-logo.png" alt=""></span>`;
    b.addEventListener("click", () => { location.href = VERA_URL; });
    header.insertBefore(b, header.firstChild);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addButton); else addButton();

  /* ---- actions handed back from Vera ---- */
  let intent = null;
  try {
    const url = new URL(location.href), raw = url.searchParams.get("vera_open");
    if (raw) {
      intent = JSON.parse(raw);
      url.searchParams.delete("vera_open");   // one-shot: a refresh must not repeat it
      history.replaceState(history.state, "", url.pathname + (url.search || "") + url.hash);
    }
  } catch { intent = null; }
  if (!intent || typeof intent !== "object") return;

  const waitFor = (test, ms = 8000) => new Promise((resolve) => {
    const t0 = Date.now(); const tick = () => { const v = test(); if (v) return resolve(v); if (Date.now() - t0 > ms) return resolve(null); setTimeout(tick, 100); }; tick();
  });
  const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch {} };

  async function run() {
    try { await (await waitFor(() => window.netChatUserReady)); } catch {}   // NetChat finished signing in
    if (intent.type === "settings") {
      if (!(await waitFor(() => window.netChatOpenSettings))) return toast("Settings isn't ready yet.");
      window.netChatOpenSettings();
      const page = String(intent.page || "").replace(/["\\]/g, "");
      if (page) setTimeout(() => $(`#settingsPage [data-sub="${page}"]`)?.click(), 80);
      return;
    }
    if (intent.type !== "screen") return;
    const screen = intent.screen;
    if (screen === "starred" || screen === "scheduled") {
      if (!(await waitFor(() => window.netChatOpenFeature))) return toast("That screen isn't ready yet.");
      return window.netChatOpenFeature(screen);
    }
    if (screen === "channels") {
      const b = await waitFor(() => $$("button,.nav-item").find((x) => /channels/i.test(x.textContent) && x.offsetParent));
      return b ? b.click() : toast("I couldn't find the Channels button.");
    }
    const map = { new_group: '[data-act="newGroup"]', add_contact: "#btnAddContact", communities: "#communitiesNavBtn" };
    const sel = map[screen];
    const el = sel && (await waitFor(() => $(sel)));
    el ? el.click() : toast("I couldn't find that button on this screen.");
  }
  run();
})();
