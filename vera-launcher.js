/* NetChat — Vera AI launcher (runs on index.html).
 * Vera is an in-page overlay (veraai.js): the header button just opens it, so there is no page load.
 * This file also lets Vera drive NetChat: window.netChatVeraNavigate({type:"settings"|"screen", ...}) opens a settings page or screen
 * using the same buttons and functions people tap themselves (Vera closes first, then calls this). */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  function addButton() {
    const header = $(".header-actions");
    if (!header || $("#veraHeaderBtn")) return;
    const b = document.createElement("button");
    b.id = "veraHeaderBtn"; b.className = "icon-btn vera-header-btn"; b.setAttribute("aria-label", "Open Vera AI"); b.title = "Vera AI";
    b.innerHTML = `<span class="vera-mini-logo"><img src="vera-logo.png" alt=""></span>`;
    b.addEventListener("click", () => { if (window.netChatOpenVera) window.netChatOpenVera(); else (window.netChatToast || console.log)("Vera is still loading. Try again in a moment."); });
    header.insertBefore(b, header.firstChild);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addButton); else addButton();

  const waitFor = (test, ms = 8000) => new Promise((resolve) => {
    const t0 = Date.now(); const tick = () => { const v = test(); if (v) return resolve(v); if (Date.now() - t0 > ms) return resolve(null); setTimeout(tick, 100); }; tick();
  });
  const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch {} };

  window.netChatVeraNavigate = async function (intent) {
    if (!intent || typeof intent !== "object") return;
    try { await window.netChatUserReady; } catch {}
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
    const sel = map[screen], el = sel && (await waitFor(() => $(sel)));
    if (!el) return toast("I couldn't find that button on this screen.");
    el.click();
    if (screen === "new_group" && intent.name) {   // best effort: pre-fill the group name field if the form shows one
      setTimeout(() => { const f = $$('input[type="text"]').find((i) => i.offsetParent && /group|name|subject/i.test((i.placeholder || "") + (i.id || "") + (i.name || ""))); if (f && !f.value) { f.value = intent.name; f.dispatchEvent(new Event("input", { bubbles: true })); } }, 350);
    }
  };
})();
