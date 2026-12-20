/* NetChat — Vera AI launcher (runs on index.html).
 * Vera is an in-page overlay (veraai.js): the header button just opens it, so there is no page load.
 */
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

  /* Navigation to NetChat screens (settings pages, new group, QR…) is done by veraai.js itself, so it cannot go out of sync with this file. */
})();
