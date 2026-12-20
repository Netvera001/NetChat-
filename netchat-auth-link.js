/* NetChat sign-in page add-on (Feature 6): "Add an account with a QR code" and the list of accounts already linked on
   this device. The normal sign-in code in auth.js is untouched; this only adds a section under the form. */
import { openLinkClaimUI, readAccounts, switchAccount, parseLinkPayload } from "./netchat-devices-core.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;

// A phone camera opened ?link=… on this page: remember it (auth.js may redirect a signed-in user to index.html).
try {
  const raw = new URL(location.href).searchParams.get("link"), id = raw && parseLinkPayload(raw);
  if (id) { sessionStorage.setItem("nc:pendingLink", id); }
} catch (_) {}

function mount() {
  const host = document.getElementById("formView"); if (!host || host.querySelector(".ncd-auth-extra")) return;
  const linked = readAccounts().filter((a) => a.kind === "linked");
  const box = document.createElement("section"); box.className = "ncd-auth-extra";
  box.innerHTML = `${linked.length ? `<h4>Accounts linked on this device</h4>${linked.map((a) => `<button type="button" class="ncd-acct-btn" data-key="${esc(a.key)}"><span class="ncd-avatar">${a.photo && /^https?:/.test(a.photo) ? `<img src="${esc(a.photo)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : icon("person")}</span><span><b>${esc(a.name || "NetChat user")}</b><small>${esc(a.netChatID || "Linked account")} · Continue</small></span></button>`).join("")}` : ""}
    <h4>Use an existing account</h4><button type="button" class="ncd-btn" id="ncdAddQr">${icon("qr_code_scanner")} Link with a QR code</button>
    <p class="ncd-note" style="text-align:left">Scan the code shown on a device already signed in to the account. The owner must approve it.</p>`;
  host.appendChild(box);
  box.querySelector("#ncdAddQr").onclick = () => openLinkClaimUI({});
  box.querySelectorAll("[data-key]").forEach((b) => b.addEventListener("click", () => switchAccount(b.dataset.key)));
}
mount(); new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });

// Opened from a QR / camera link: go straight to the review screen.
try { const id = sessionStorage.getItem("nc:pendingLink"); if (id) { sessionStorage.removeItem("nc:pendingLink"); setTimeout(() => openLinkClaimUI({ prefillId: id }), 400); } } catch (_) {}
