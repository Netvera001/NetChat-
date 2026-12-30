/* NetChat — "Select contact" screen behind the + button. Search only filters people already in your chat list. */
import { collection, query, where, doc, getDocsFromCache, getDocs, getDocFromCache, getDoc } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const me = () => window.netChatAuthUser?.uid || "";
let root, people = [];

async function loadContacts(fresh) {
  const db = window.netChatDB, q = query(collection(db, "chats"), where("participants", "array-contains", me()));
  let snap = fresh ? null : await getDocsFromCache(q).catch(() => null);
  if (!snap || snap.empty) snap = await getDocs(q);
  const ids = new Set();
  snap.forEach((d) => {
    const c = d.data();
    if (c.isGroup || c.type === "group" || window.NCLock?.isLocked(d.id)) return;
    const other = (c.participants || []).filter((u) => u !== me());
    if (other.length === 1) ids.add(other[0]);
  });
  const found = await Promise.all([...ids].map(async (uid) => {
    const ref = doc(db, "user", uid);
    const s = (!fresh && await getDocFromCache(ref).catch(() => null)) || await getDoc(ref).catch(() => null);
    return s?.exists() ? { ...s.data(), uid } : null;
  }));
  people = found.filter(Boolean).sort((a, b) => String(a.userFullname || "").localeCompare(String(b.userFullname || "")));
}

const found = {}; // exact-ID lookups already made: id -> person, null (nobody) or undefined (not yet)

/* Someone new: only a complete NetChat number is looked up, so people cannot be browsed by typing parts of numbers. */
function fullId(term) { const m = term.replace(/[\s-]/g, "").match(/^(?:nc)?(\d{11})$/i); return m ? "NC" + m[1] : ""; }
async function lookup(id) {
  found[id] = "busy";
  try {
    const snap = await getDocs(query(collection(window.netChatDB, "user"), where("netChatID", "==", id)));
    const d = snap.docs.find((x) => x.id !== me());
    // An empty answer from the phone's own cache (no network) does not mean nobody has this number.
    found[id] = d ? { ...d.data(), uid: d.id, isNew: true } : snap.metadata.fromCache ? "failed" : null;
  } catch (e) { console.warn(e); found[id] = "failed"; }
  draw();
}

function draw() {
  if (!root) return;
  const term = root.querySelector("input").value.trim().toLowerCase(), digits = term.replace(/\D/g, "");
  const mine = window.netChatUserData || {};
  const all = [{ ...mine, uid: me(), self: true, userFullname: `${mine.userFullname || "My account"} (You)` }, ...people];
  const list = all.filter((p) => !term || String(p.userFullname || "").toLowerCase().includes(term) ||
    (digits && [p.netChatID, p.netChatId, p.phone, p.phoneNumber].some((n) => String(n || "").replace(/\D/g, "").includes(digits))));
  const box = root.querySelector(".nct-people");
  const id = list.length ? "" : fullId(term);
  if (id && (found[id] === undefined || (found[id] === "failed" && root.dataset.retry === id))) { delete root.dataset.retry; lookup(id); }
  if (id && found[id]?.uid) list.push(found[id]);
  box.replaceChildren(...list.map((p) => {
    const row = document.createElement("button"); row.type = "button"; row.className = "nct-row";
    const img = document.createElement("img"); img.src = p.profileImage || "default-avatar.png"; img.alt = "";
    const text = document.createElement("span"), name = document.createElement("b"), num = document.createElement("small");
    name.textContent = (p.userFullname || "NetChat User") + (p.isNew ? " · tap to chat" : ""); num.textContent = p.self ? "Personal notes" : p.netChatID || p.netChatId || "";
    text.append(name, num); row.append(img, text);
    row.onclick = () => { close(); if (p.self) return window.netChatOpenNotes?.(); // your own row opens Personal notes
      window.netChatOpenConversation({ ...p, isGroup: false }, [me(), p.uid].sort().join("_"), { focus: true }); };
    return row;
  }));
  if (!list.length) {
    const state = id && found[id];
    const message = state === "busy" ? "Searching for this number..." : state === null ? "No NetChat account has this number." : state === "failed" ? "Could not search. Check your connection, then type the number again." : /\d/.test(term) ? "Not in your chats. Type the full number, like NC12345678901." : term ? "No match in your chats. To find someone new, type their full NetChat number." : "No contacts in your chats yet.";
    box.innerHTML = `<p class="nct-empty">${message}</p>`;
    if (state === "failed") root.dataset.retry = id; // the next keystroke tries again
  }
  root.querySelector(".nct-count").textContent = `${people.length} contact${people.length === 1 ? "" : "s"}`;
}

const close = () => { root?.remove(); root = null; };
async function refresh(fresh) {
  try { await loadContacts(fresh); draw(); }
  catch (e) { console.warn(e); const c = root?.querySelector(".nct-count"); if (c) c.textContent = "Could not load. Check your connection."; }
}

/* Share profile / Scan code switch on top of the existing QR screens. */
function qr(which) {
  (which === "scan" ? window.netChatOpenScanQR : window.netChatOpenMyQR)?.();
  const screen = [...document.querySelectorAll(".nq-overlay")].pop(); if (!screen) return;
  const tabs = document.createElement("div"); tabs.className = "nct-tabs";
  for (const [key, label] of [["mine", "Share profile"], ["scan", "Scan code"]]) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.className = key === which ? "on" : "";
    b.onclick = () => { if (key === which) return; screen.querySelector("[data-close]").click(); setTimeout(() => qr(key), 320); };
    tabs.append(b);
  }
  screen.querySelector(".nq-head").after(tabs);
}

async function invite() {
  const url = location.origin + location.pathname, text = "Chat with me on NetChat";
  try { if (navigator.share) return await navigator.share({ title: "NetChat", text, url }); } catch (e) { if (e.name === "AbortError") return; }
  try { await navigator.clipboard.writeText(`${text}: ${url}`); window.alert("Invite link copied."); }
  catch { window.prompt("Copy your invite link", url); }
}

const actions = {
  group: () => { close(); document.querySelector('.mi[data-act="newGroup"]')?.click(); },
  contact: () => { close(); qr("scan"); },
  qr: () => { close(); qr("mine"); },
  community: () => { close(); window.netChatOpenFeature?.("communities"); },
  event: () => { close(); window.netChatOpenEvents?.(true); },
  settings: () => { close(); window.netChatOpenSettings?.(); },
  help: () => { close(); window.netChatOpenFeature?.("help"); },
  invite,
  contacts: () => root.querySelector(".nct-label").scrollIntoView({ behavior: "smooth" }),
  refresh: () => { root.querySelector(".nct-count").textContent = "Refreshing…"; refresh(true); },
  search: () => { root.classList.add("searching"); root.querySelector("input").focus(); },
  unsearch: () => { root.classList.remove("searching"); root.querySelector("input").value = ""; draw(); },
  menu: () => { const m = root.querySelector(".nct-menu"); m.hidden = !m.hidden; }
};

function open() {
  if (root || !me()) return;
  const row = (act, ic, label, extra = "") => `<div class="nct-line"><button type="button" class="nct-row" data-do="${act}"><i>${icon(ic)}</i><span><b>${label}</b></span></button>${extra}</div>`;
  const btn = (act, ic, label, cls = "ncl-icon") => `<button type="button" class="${cls}" data-do="${act}" aria-label="${label}">${icon(ic)}</button>`;
  root = document.createElement("div"); root.className = "ncl nct";
  root.innerHTML = `<div class="ncl-panel"><header><button type="button" class="ncl-icon ncl-back" aria-label="Back">${icon("arrow_back")}</button>
    <div class="nct-title"><h2>Select contact</h2><small class="nct-count">Loading…</small></div>${btn("search", "search", "Search")}${btn("menu", "more_vert", "More options")}
    <div class="nct-search">${btn("unsearch", "arrow_back", "Close search")}<input type="search" placeholder="Search name or number" autocomplete="off"></div></header>
    <div class="nct-menu" hidden>${[["settings", "Contact settings"], ["invite", "Invite a friend"], ["contacts", "Contacts"], ["refresh", "Refresh"], ["help", "Help"]].map(([a, t]) => `<button type="button" data-do="${a}">${t}</button>`).join("")}</div>
    <div class="ncl-body">${row("group", "group_add", "New group")}${row("contact", "person_add", "New contact", btn("qr", "qr_code_2", "My QR code"))}${row("community", "groups", "New community")}${row("event", "event", "New event")}
    <p class="nct-label">Contacts on NetChat</p><div class="nct-people"></div></div></div>`;
  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-do]");
    if (b?.dataset.do !== "menu") root.querySelector(".nct-menu").hidden = true;
    if (b) actions[b.dataset.do]();
  });
  root.querySelector(".ncl-back").onclick = close;
  root.querySelector("input").addEventListener("input", draw);
  document.body.append(root);
  draw(); refresh(false);
}

document.getElementById("fabBtn")?.addEventListener("click", () => {
  document.getElementById("fabWrapper")?.classList.remove("active"); // replaces the old floating search box
  open();
  setTimeout(() => { if (root) document.activeElement?.blur(); }, 230);
});
