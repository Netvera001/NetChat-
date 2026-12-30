/* NetChat — Group Stories.
   Members of a group chat can post photo / video / text stories that only that group's members can see.
   Storage:  Firestore  chats/{groupId}/stories/{storyId}            (+ /views/{uid}, /reactions/{uid})
   Media:    the existing Cloudinary uploader (window.netChatUploadMedia, preset My_NetChat_chat)
   Access:   firestore.rules ("GROUP STORIES" block) — read/write only by participants of that group chat.
   Design:   the approved stop.html story bar + viewer + composer. Nothing here touches 1:1 chats, Status or messages
             except one normal text message when someone replies to a story. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { esc, segmentedRing, floatReaction } from "./netchat-status-ui.js";
import { gridUrl } from "./netchat-media.js";

const DAY = 86400000;
const GRADS = [
  "linear-gradient(135deg,#0ea5e9,#2563eb 55%,#4f46e5)",
  "linear-gradient(135deg,#6366f1,#8b5cf6 55%,#ec4899)",
  "linear-gradient(135deg,#005c4b,#0b3d3c 55%,#0f172a)",
  "linear-gradient(135deg,#ea580c,#dc2626 55%,#7f1d1d)",
];
const REACTIONS = ["❤️", "🔥", "👏", "😂", "😮"];
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || (() => {}))(m); } catch { /* ignore */ } };
const me = () => window.netChatAuthUser?.uid || "";
const db = () => window.netChatDB;
const ms = (t) => (!t ? Date.now() : t.toMillis ? t.toMillis() : new Date(t).getTime());
const ago = (t) => { const m = Math.floor((Date.now() - ms(t)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`; };
const live = (s) => ms(s.expiresAt) > Date.now();
const firstName = (n) => String(n || "Member").trim().split(/\s+/)[0].slice(0, 12);
const avatarFor = (name, photo) => photo || "data:image/svg+xml," + encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='96' height='96'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#0ea5e9'/><stop offset='1' stop-color='#4f46e5'/></linearGradient></defs><rect width='96' height='96' fill='url(#g)'/><text x='48' y='62' font-family='Arial' font-size='42' font-weight='bold' fill='white' text-anchor='middle'>${esc((String(name || "?").trim()[0] || "?").toUpperCase())}</text></svg>`);

/* ------------------------------------------------------------------ state */
const S = { gid: "", chat: null, unsub: null, stories: [], error: "", tick: null, bar: null, q: [], idx: 0, raf: null, remaining: 5000, start: 0, paused: false, open: false, video: null, muted: false, seenSent: new Set(), token: 0 };
const viewedKey = () => `nx:gs:viewed:${S.gid}`;
const viewedSet = () => { try { return new Set(JSON.parse(localStorage.getItem(viewedKey()) || "[]")); } catch { return new Set(); } };
const markViewed = (id) => { try { const v = viewedSet(); v.add(id); localStorage.setItem(viewedKey(), JSON.stringify([...v].slice(-300))); } catch { /* ignore */ } };

function canPost() {
  const c = S.chat || {}, uid = me();
  if (!uid) return false;
  if (c.onlyAdminsCanMessage !== true) return true;
  return c.createdBy === uid || c.ownerId === uid || (Array.isArray(c.admins) && c.admins.includes(uid));
}

/* ------------------------------------------------------------------ bar */
function ensureBar() {
  if (S.bar && S.bar.isConnected) return S.bar;
  const header = $("#chatScreen .chat-header");
  if (!header) return null;
  const bar = document.createElement("section");
  bar.id = "gsBar"; bar.className = "gs-bar"; bar.hidden = true; bar.setAttribute("aria-label", "Group stories");
  bar.innerHTML = `<svg class="gs-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs><linearGradient id="gsGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#38bdf8"/><stop offset=".5" stop-color="#6366f1"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs></svg><div class="gs-add"><button type="button" class="gs-add-btn" id="gsAddBtn" aria-label="Add your story">${icon("add")}</button><span>Add</span></div>
    <div class="gs-marquee" id="gsMarquee"><div class="gs-track" id="gsTrack"></div></div><div class="gs-fade" aria-hidden="true"></div>`;
  header.after(bar);
  $("#gsAddBtn", bar).addEventListener("click", () => openCreate());
  const track = $("#gsTrack", bar);
  track.addEventListener("click", (e) => { const b = e.target.closest("[data-gs-uid]"); if (b) openViewer(b.dataset.gsUid); });
  const m = $("#gsMarquee", bar);
  m.addEventListener("pointerdown", () => bar.classList.add("hold"));
  ["pointerup", "pointercancel", "pointerleave"].forEach((t) => m.addEventListener(t, () => bar.classList.remove("hold")));
  S.bar = bar;
  return bar;
}

function groups() {
  const seen = viewedSet(), uid = me(), map = new Map();
  S.stories.filter(live).sort((a, b) => ms(a.createdAt) - ms(b.createdAt)).forEach((s) => {
    if (!map.has(s.uid)) map.set(s.uid, { uid: s.uid, name: s.name, photo: s.photo, items: [] });
    const g = map.get(s.uid); g.items.push(s); if (s.name) g.name = s.name; if (s.photo) g.photo = s.photo;
  });
  const list = [...map.values()].map((g) => ({ ...g, flags: g.items.map((i) => g.uid === uid || seen.has(i.id)), mine: g.uid === uid }));
  list.forEach((g) => { g.unseen = g.flags.filter((f) => !f).length; g.latest = ms(g.items[g.items.length - 1].createdAt); });
  return list.sort((a, b) => (b.mine - a.mine) || ((b.unseen > 0) - (a.unseen > 0)) || (b.latest - a.latest));
}

let renderSig = "", resizeObs = null;
function render() {
  const bar = ensureBar(); if (!bar) return;
  bar.hidden = !S.gid;
  $("#gsAddBtn", bar).parentElement.hidden = !canPost();
  const track = $("#gsTrack", bar), marquee = $("#gsMarquee", bar);
  const reset = () => { track.classList.remove("loop"); track.style.removeProperty("--gs-shift"); track.style.removeProperty("--gs-dur"); };
  if (S.error) {
    const sig = "err:" + S.error + canPost(); if (sig === renderSig) return; renderSig = sig; reset();
    track.innerHTML = `<p class="gs-note">${S.error === "permission-denied" ? "Group stories are not available yet. Publish the updated firestore.rules." : "Could not load stories. Check your connection."}</p>`; return;
  }
  const gs = groups();
  if (!gs.length) {
    const sig = "empty:" + canPost(); if (sig === renderSig) return; renderSig = sig; reset();
    track.innerHTML = `<p class="gs-note">${canPost() ? "No stories yet — tap + to share one" : "No stories yet"}</p>`; return;
  }
  // Rebuild only when something visible changed, so the scrolling never jumps or restarts on its own.
  const sig = gs.map((g) => `${g.uid}|${g.items.length}|${g.flags.map((f) => (f ? 1 : 0)).join("")}|${g.photo || ""}|${g.name || ""}`).join(";") + "#" + marquee.clientWidth;
  if (sig === renderSig && track.firstElementChild) return;
  renderSig = sig; reset();
  const item = (g) => `<button type="button" class="gs-item" data-gs-uid="${esc(g.uid)}" aria-label="${esc(g.name || "Member")}'s story">
      <span class="gs-ring"><span class="gs-ring-svg">${segmentedRing(g.items.length, g.flags, { size: 42, stroke: 2.4 })}</span><img src="${esc(avatarFor(g.name, g.photo))}" alt="" loading="lazy" decoding="async"></span>
      <span class="gs-name">${g.mine ? "You" : esc(firstName(g.name))}</span></button>`;
  const set = gs.map(item).join("");
  track.innerHTML = `<div class="gs-set">${set}</div>`;
  // If everyone fits in the bar, leave it still (no repeats). Only when there are MORE stories than the bar can show,
  // append one identical copy and slide exactly one set-width left, forever: the loop point is invisible, so it never jumps.
  requestAnimationFrame(() => {
    const one = $(".gs-set", track); if (!one) return;
    const view = marquee.clientWidth || 320;
    const w = Math.max(1, one.getBoundingClientRect().width);
    if (w <= view - 6) return;                      // fits: no animation, no duplicates
    track.insertAdjacentHTML("beforeend", `<div class="gs-set" aria-hidden="true">${set.replace(/data-gs-uid=/g, 'tabindex="-1" data-gs-uid=')}</div>`);
    track.style.setProperty("--gs-shift", `${w.toFixed(2)}px`);
    track.style.setProperty("--gs-dur", `${Math.max(10, w / 32).toFixed(2)}s`);   // ~32 px per second: calm and constant
    track.classList.add("loop");
  });
}
// re-measure when the bar is resized (rotation / keyboard) — rebuild only if the width really changed
function watchSize() {
  if (resizeObs || !window.ResizeObserver || !S.bar) return;
  let last = 0;
  resizeObs = new ResizeObserver((entries) => { const w = Math.round(entries[0].contentRect.width); if (last && Math.abs(w - last) > 40 && S.gid) { renderSig = ""; render(); } last = w; });
  resizeObs.observe($("#gsMarquee", S.bar));
}

/* "Seen" lives in Firestore (chats/{group}/stories/{id}/views/{me}), so it survives a refresh, another phone or cleared storage.
   The phone's own storage is only a quick cache of it. */
const seenChecked = new Set();
async function hydrateSeen(token) {
  const uid = me(); if (!uid || !S.gid) return;
  const gid = S.gid, seen = viewedSet();
  const todo = S.stories.filter((s) => s.uid !== uid && !seen.has(s.id) && !seenChecked.has(gid + "/" + s.id));
  if (!todo.length) return;
  let changed = false;
  await Promise.all(todo.map(async (s) => {
    seenChecked.add(gid + "/" + s.id);
    try { const v = await F.getDoc(F.doc(db(), "chats", gid, "stories", s.id, "views", uid)); if (v.exists()) { markViewed(s.id); changed = true; } }
    catch { seenChecked.delete(gid + "/" + s.id); }
  }));
  if (changed && token === S.token) { renderSig = ""; render(); }
}

/* ------------------------------------------------------------------ data */
function detach() {
  S.token++; if (S.unsub) { try { S.unsub(); } catch { /* ignore */ } S.unsub = null; }
  clearInterval(S.tick); S.tick = null;
  closeViewer(); closeCreate();
  S.gid = ""; S.chat = null; S.stories = []; S.error = ""; renderSig = "";
  if (S.bar) S.bar.hidden = true;
}

function attach(gid, chat) {
  if (!gid || !me() || !db()) return;
  if (S.gid === gid && S.unsub) { S.chat = chat || S.chat; render(); return; }
  detach();
  if (chat && Array.isArray(chat.participants) && !chat.participants.includes(me())) return;   // not a member: nothing to show
  S.gid = gid; S.chat = chat || null; S.error = "";
  const token = ++S.token;
  ensureBar(); watchSize(); render();
  try {
    const q = F.query(F.collection(db(), "chats", gid, "stories"), F.where("expiresAt", ">", new Date()));
    S.unsub = F.onSnapshot(q, (snap) => {
      if (token !== S.token) return;
      S.error = "";
      S.stories = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      render(); hydrateSeen(token);
    }, (err) => { if (token !== S.token) return; console.warn("GROUP STORIES: listener failed:", err?.code || err); S.error = err?.code || "error"; S.stories = []; render(); });
  } catch (e) { console.warn("GROUP STORIES: could not start:", e); S.error = "error"; render(); }
  S.tick = setInterval(() => { if (S.gid) render(); }, 60000);
  // tidy up (best effort): remove MY expired stories; the rules only allow an author to delete their own
  F.getDocs(F.query(F.collection(db(), "chats", gid, "stories"), F.where("expiresAt", "<=", new Date()))).then((snap) => snap.docs.forEach((d) => { if (d.data().uid === me()) F.deleteDoc(d.ref).catch(() => {}); })).catch(() => {});
}

window.addEventListener("netchat:group-open", (e) => { const d = e.detail || {}; attach(d.conversationId, d.chat); });
window.addEventListener("netchat:private-open", detach);
document.addEventListener("click", (e) => { if (e.target.closest("#closeChatBtn")) detach(); }, true);

/* ------------------------------------------------------------------ viewer */
function buildViewer() {
  if ($("#gsViewer")) return $("#gsViewer");
  const v = document.createElement("div");
  v.id = "gsViewer"; v.className = "gs-viewer"; v.setAttribute("role", "dialog"); v.setAttribute("aria-modal", "true"); v.setAttribute("aria-label", "Group story");
  v.innerHTML = `<div class="gs-vwrap">
    <div class="gs-media" id="gsMedia"></div>
    <div class="gs-shade top"></div><div class="gs-shade bot"></div>
    <div class="gs-zones"><div class="gs-zone prev" data-z="prev"></div><div class="gs-zone next" data-z="next"></div></div>
    <div class="gs-top">
      <div class="gs-progress" id="gsProgress"></div>
      <div class="gs-head">
        <div class="gs-who"><img id="gsAva" alt=""><div><p id="gsWho"></p><p id="gsWhen"></p></div></div>
        <div class="gs-head-actions"><button type="button" class="gs-ic" id="gsMute" aria-label="Mute" hidden>${icon("volume_up")}</button><button type="button" class="gs-ic" id="gsClose" aria-label="Close">${icon("close")}</button></div>
      </div>
    </div>
    <div class="gs-float" id="gsFloat" aria-hidden="true"></div>
    <div class="gs-bottom">
      <div class="gs-caption" id="gsCaption" hidden><p></p></div>
      <div class="gs-react" id="gsReact">${REACTIONS.map((r) => `<button type="button" data-r="${r}" aria-label="React ${r}">${r}</button>`).join("")}</div>
      <form class="gs-reply" id="gsReply" autocomplete="off"><input id="gsReplyInput" maxlength="400" placeholder="Reply to story in group chat…" enterkeyhint="send"><button type="submit" class="gs-send" aria-label="Send reply">${icon("send")}</button></form>
      <div class="gs-own" id="gsOwn" hidden><button type="button" class="gs-seen" id="gsSeen">${icon("visibility")}<span>Seen by</span><b id="gsSeenN">0</b></button><button type="button" class="gs-del" id="gsDel" aria-label="Delete story">${icon("delete")}</button></div>
      <p class="gs-flash" id="gsFlash" aria-live="polite"></p>
    </div>
  </div>
  <div class="gs-sheet-bk" id="gsSeenBk"></div>
  <div class="gs-sheet" id="gsSeenSheet"><div class="gs-grab"></div><h3>${icon("visibility")}Seen by <b id="gsSeenCount">0</b></h3><div class="gs-seen-list" id="gsSeenList"></div></div>
  <div class="gs-confirm" id="gsConfirm" hidden><div class="gs-confirm-card"><b>Delete this story?</b><p>It will be removed for everyone in the group.</p><div><button type="button" id="gsDelNo">Cancel</button><button type="button" class="danger" id="gsDelYes">Delete</button></div></div></div>`;
  document.body.appendChild(v);

  $("#gsClose", v).addEventListener("click", closeViewer);
  $("#gsMute", v).addEventListener("click", () => { S.muted = !S.muted; if (S.video) S.video.muted = S.muted; $("#gsMute", v).innerHTML = icon(S.muted ? "volume_off" : "volume_up"); });
  $$(".gs-react button", v).forEach((b) => b.addEventListener("click", () => react(b.dataset.r)));
  $("#gsReply", v).addEventListener("submit", sendReply);
  const inp = $("#gsReplyInput", v);
  inp.addEventListener("focus", () => hold(true)); inp.addEventListener("blur", () => hold(false));
  $("#gsSeen", v).addEventListener("click", openSeen);
  $("#gsSeenBk", v).addEventListener("click", closeSeen);
  $("#gsDel", v).addEventListener("click", () => { hold(true); $("#gsConfirm", v).hidden = false; });
  $("#gsDelNo", v).addEventListener("click", () => { $("#gsConfirm", v).hidden = true; hold(false); });
  $("#gsDelYes", v).addEventListener("click", deleteCurrent);
  $("#gsSeenList", v).addEventListener("click", openChatWith);

  // tap left/right, hold to pause, swipe down to close
  const z = $(".gs-zones", v); let down = 0, y0 = 0, swiping = false;
  z.addEventListener("pointerdown", (e) => { down = performance.now(); y0 = e.clientY; swiping = false; pauseT(); });
  z.addEventListener("pointermove", (e) => { if (!down) return; const dy = e.clientY - y0; if (dy > 12) swiping = true; if (swiping) $(".gs-vwrap", v).style.transform = `translateY(${Math.max(0, dy)}px)`; });
  const end = (e) => {
    if (!down) return; const held = performance.now() - down, dy = (e.clientY || y0) - y0; down = 0;
    $(".gs-vwrap", v).style.transform = "";
    if (swiping && dy > 110) { closeViewer(); return; }
    resumeT();
    if (held < 260 && Math.abs(dy) < 12) { (e.clientX - z.getBoundingClientRect().left) < z.offsetWidth * 0.33 ? prev() : next(); }
  };
  z.addEventListener("pointerup", end); z.addEventListener("pointercancel", end);
  document.addEventListener("keydown", (e) => { if (!S.open) return; if (e.key === "Escape") { if (!$("#gsSeenSheet").classList.contains("open")) closeViewer(); else closeSeen(); } if (e.key === "ArrowRight") next(); if (e.key === "ArrowLeft") prev(); });
  return v;
}

function queueFrom(uid) {
  const gs = groups(), i = Math.max(0, gs.findIndex((g) => g.uid === uid));
  const ordered = [...gs.slice(i), ...gs.slice(0, i)];       // start at the tapped person, continue through the rest
  const q = []; ordered.forEach((g) => g.items.forEach((s) => q.push(s)));
  const firstUnseen = Math.max(0, gs[i].flags.findIndex((f) => !f));
  return { q, start: gs[i].mine ? 0 : firstUnseen };
}

function openViewer(uid) {
  const { q, start } = queueFrom(uid); if (!q.length) return;
  const v = buildViewer(); S.q = q; S.open = true; v.classList.add("active"); document.documentElement.classList.add("gs-lock");
  show(start);
}

/* open ONE story from a reply card in the chat: tell the person clearly if it has expired or was deleted.
   New replies carry the exact story id. Older replies (sent before that) only carry the author, the time and a preview line,
   so the story is looked up from Firestore by those. Nothing is guessed: if it can't be found it is reported as gone. */
const previewOf = (s) => (s.type === "text" ? (s.text || "Text story") : (s.caption || (s.type === "video" ? "Video story" : "Photo story")));
async function findStory(groupId, hint) {
  const col = F.collection(db(), "chats", groupId, "stories");
  const snap = await F.getDocs(F.query(col, F.where("uid", "==", hint.owner)));
  const want = String(hint.preview || "").slice(0, 280);
  const all = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const before = all.filter((x) => !hint.ts || ms(x.createdAt) <= hint.ts + 15000);
  const exact = before.filter((x) => previewOf(x).slice(0, 280) === want);
  // Older replies carry no story id: open only when exactly one story can be the original. "Photo story" alone identifies nothing.
  if (/^(Photo|Video|Text) story$/.test(want)) return null;
  return exact.length === 1 ? exact[0] : null;
}
async function openStoryById(groupId, storyId, hint = {}) {
  if (!groupId) return;
  if (S.gid && groupId !== S.gid) { toast("Open that group to view its story."); return; }
  try {
    let story = null;
    if (storyId) { const snap = await F.getDoc(F.doc(db(), "chats", groupId, "stories", storyId)); if (snap.exists()) story = { id: snap.id, ...snap.data() }; }
    else if (hint.owner) story = await findStory(groupId, hint);
    const gone = (text) => (window.netChatStatusUnavailable ? window.netChatStatusUnavailable(text, "Story unavailable") : toast(text));
    if (!story) return gone("This story is no longer available. It was deleted or has expired.");
    if (!live(story)) return gone("This story has expired.");
    const cached = S.stories.find((x) => x.id === story.id);
    const v = buildViewer(); S.q = [cached || story]; S.open = true; v.classList.add("active"); document.documentElement.classList.add("gs-lock");
    show(0);
  } catch (err) {
    console.warn("GROUP STORIES: could not open story:", err?.code || err);
    toast(err?.code === "permission-denied" ? "You can’t view this story." : "Could not open this story.");
  }
}
window.netChatOpenGroupStory = openStoryById;

function closeViewer() {
  if (!S.open) return;
  S.open = false; cancelAnimationFrame(S.raf); killMedia();
  const v = $("#gsViewer"); if (v) { v.classList.remove("active", "paused"); closeSeen(); const c = $("#gsConfirm", v); if (c) c.hidden = true; }
  document.documentElement.classList.remove("gs-lock");
  renderSig = ""; render();
}

function killMedia() { if (S.video) { try { S.video.pause(); S.video.removeAttribute("src"); S.video.load(); } catch { /* ignore */ } S.video = null; } const m = $("#gsMedia"); if (m) m.innerHTML = ""; }
const cur = () => S.q[S.idx];

function segmentsFor(i) {
  const uid = S.q[i].uid; let a = i, b = i;
  while (a > 0 && S.q[a - 1].uid === uid) a--; while (b < S.q.length - 1 && S.q[b + 1].uid === uid) b++;
  return { a, b };
}

function show(i) {
  if (i < 0 || i >= S.q.length) return closeViewer();
  S.idx = i; cancelAnimationFrame(S.raf); killMedia(); S.paused = false; $("#gsViewer").classList.remove("paused");
  const s = cur(), uid = me(), v = $("#gsViewer"), mine = s.uid === uid;
  const { a, b } = segmentsFor(i);
  $("#gsProgress").innerHTML = Array.from({ length: b - a + 1 }, (_, k) => `<div class="gs-seg"><i style="width:${a + k < i ? 100 : 0}%"></i></div>`).join("");
  $("#gsAva").src = avatarFor(s.name, s.photo); $("#gsWho").textContent = mine ? "You" : (s.name || "Member"); $("#gsWhen").textContent = ago(s.createdAt);
  const cap = $("#gsCaption"), text = s.type === "text" ? "" : (s.caption || "");
  cap.hidden = !text; $("p", cap).textContent = text;
  $("#gsReact").hidden = mine; $("#gsReply").hidden = mine; $("#gsOwn").hidden = !mine;
  $("#gsFlash").textContent = ""; $("#gsReplyInput").value = "";
  $("#gsMute").hidden = s.type !== "video";
  const media = $("#gsMedia"); let dur = 5000;
  if (s.type === "text") {
    media.innerHTML = `<div class="gs-text" style="background:${GRADS[s.background] || GRADS[0]}"><p>${esc(s.text || "")}</p></div>`;
  } else if (s.type === "image") {
    media.innerHTML = `<div class="gs-photo"><img class="bg" src="${esc(s.mediaUrl)}" alt="" aria-hidden="true"><img class="fg" src="${esc(s.mediaUrl)}" alt="Story photo"></div>`;
    const fg = $(".fg", media), box = $(".gs-photo", media);
    const fit = () => box.classList.toggle("portrait", fg.naturalHeight > 0 && fg.naturalWidth / fg.naturalHeight <= 0.62);
    if (fg.complete) fit(); else fg.addEventListener("load", fit, { once: true });
  } else {
    media.innerHTML = `<div class="gs-photo"><video playsinline autoplay preload="auto"></video></div>`;
    const vid = $("video", media); vid.src = s.mediaUrl; vid.muted = S.muted; S.video = vid; dur = 0;
    const box = $(".gs-photo", media);
    vid.addEventListener("loadedmetadata", () => box.classList.toggle("portrait", vid.videoHeight > 0 && vid.videoWidth / vid.videoHeight <= 0.62), { once: true });
    vid.addEventListener("timeupdate", () => { if (!vid.duration || !isFinite(vid.duration)) return; const f = $$("#gsProgress .gs-seg")[i - a]?.firstElementChild; if (f) f.style.width = (vid.currentTime / vid.duration * 100) + "%"; });
    vid.addEventListener("ended", next);
    vid.addEventListener("error", () => runTimer(5000), { once: true });
    vid.play().catch(() => { /* blocked autoplay: the user can tap to continue */ });
  }
  if (dur) runTimer(dur);
  // remember it locally and tell the author (never for my own story)
  markViewed(s.id);
  if (!mine && !S.seenSent.has(s.id)) {
    S.seenSent.add(s.id);
    const d = window.netChatUserData || {};
    F.setDoc(F.doc(db(), "chats", S.gid, "stories", s.id, "views", uid), { uid, name: String(d.userFullname || "Member").slice(0, 80), photo: String(d.profileImage || "").slice(0, 500), viewedAt: F.serverTimestamp() }, { merge: true }).catch((e) => console.warn("GROUP STORIES: view not recorded:", e?.code || e));
  }
  if (mine) refreshSeenCount();
}

function runTimer(dur) {
  S.remaining = dur; S.start = performance.now();
  const seg = () => $$("#gsProgress .gs-seg")[S.idx - segmentsFor(S.idx).a]?.firstElementChild;
  const step = (t) => {
    if (!S.open) return;
    if (S.paused) { S.raf = requestAnimationFrame(step); return; }
    const p = Math.min((t - S.start) / S.remaining, 1), f = seg(); if (f) f.style.width = p * 100 + "%";
    if (p >= 1) next(); else S.raf = requestAnimationFrame(step);
  };
  S.raf = requestAnimationFrame(step);
}
function pauseT() {
  if (S.paused) return; S.paused = true;
  const f = $$("#gsProgress .gs-seg")[S.idx - segmentsFor(S.idx).a]?.firstElementChild;
  if (!S.video && f) { S.remaining *= 1 - (parseFloat(f.style.width) || 0) / 100; S.start = performance.now(); }
  if (S.video) S.video.pause(); $("#gsViewer").classList.add("paused");
}
function resumeT() { if (!S.paused || S.typing) return; S.paused = false; S.start = performance.now(); if (S.video) S.video.play().catch(() => {}); $("#gsViewer").classList.remove("paused"); }
function hold(on) { S.typing = on; if (on) pauseT(); else resumeT(); }
function next() { if (S.idx < S.q.length - 1) show(S.idx + 1); else closeViewer(); }
function prev() { show(Math.max(0, S.idx - 1)); }
const flash = (t) => { const n = $("#gsFlash"); if (!n) return; n.textContent = t; clearTimeout(flash._t); flash._t = setTimeout(() => { n.textContent = ""; }, 2200); };

/* reactions + replies */
async function react(emoji) {
  const s = cur(), uid = me(); if (!s || !uid) return;
  floatReaction($("#gsFloat"), emoji);
  try { await F.setDoc(F.doc(db(), "chats", S.gid, "stories", s.id, "reactions", uid), { uid, emoji, createdAt: F.serverTimestamp() }, { merge: true }); flash(`Reacted ${emoji}`); }
  catch (e) { console.warn("GROUP STORIES: reaction failed:", e?.code || e); toast("Could not send reaction"); }
}

function storyThumb(s) {
  const url = s.type === "text" || !s.mediaUrl ? "" : gridUrl(String(s.mediaUrl), 240);
  return url.length <= 500 ? url : "";
}
async function sendReply(e) {
  e.preventDefault();
  const s = cur(), uid = me(), input = $("#gsReplyInput"), text = input.value.trim(); if (!s || !uid || !text) return;
  const btn = $(".gs-send"); btn.disabled = true;
  try {
    const chatRef = F.doc(db(), "chats", S.gid);
    const snap = await F.getDoc(chatRef); const participants = (snap.exists() && snap.data().participants) || S.chat?.participants || [];
    const preview = s.type === "text" ? (s.text || "Text story") : (s.caption || (s.type === "video" ? "Video story" : "Photo story"));
    const msg = { clientId: `gs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, senderId: uid, text, media: [], timestamp: F.serverTimestamp(), status: "sent",
      replyTo: { messageId: "", senderId: s.uid, senderName: String(s.name || "").slice(0, 100), text: `Story · ${preview}`.slice(0, 300), type: s.type === "image" ? "image" : "text", thumb: storyThumb(s),
        // lets the reply card open this exact story later (same allowed field the Status replies use, so no rules change is needed)
        statusRef: { ownerUid: s.uid, statusId: s.id, groupId: S.gid, type: s.type, thumb: storyThumb(s) } } };
    const ref = await F.addDoc(F.collection(chatRef, "messages"), { ...msg, ...window.netChatExpiry(snap.data()) });
    const upd = { lastMessage: `↩ ${text}`.slice(0, 120), lastMessageSenderId: uid, lastMessageAt: F.serverTimestamp(), lastMessageStatus: "sent", lastMessageId: ref.id };
    participants.filter((p) => p !== uid).forEach((p) => { upd[`unreadCount.${p}`] = F.increment(1); });
    await F.updateDoc(chatRef, upd).catch(() => {});
    input.value = ""; input.blur(); flash("Reply sent to the group chat");
  } catch (err) { console.warn("GROUP STORIES: reply failed:", err?.code || err); toast("Could not send reply"); }
  finally { btn.disabled = false; }
}

/* own story: seen-by list, tap to message, delete */
async function loadViews(storyId) {
  const snap = await F.getDocs(F.collection(db(), "chats", S.gid, "stories", storyId, "views"));
  return snap.docs.map((d) => ({ uid: d.id, ...d.data() })).filter((x) => x.uid !== me()).sort((a, b) => ms(b.viewedAt) - ms(a.viewedAt));
}
async function refreshSeenCount() { const s = cur(); if (!s || s.uid !== me()) return; const id = s.id; try { const v = await loadViews(id); if (cur()?.id === id) $("#gsSeenN").textContent = v.length; } catch { /* ignore */ } }
async function openSeen() {
  const s = cur(); if (!s || s.uid !== me()) return;
  hold(true);
  const list = $("#gsSeenList"); list.innerHTML = `<div class="gs-skel"><i></i><span><b></b><u></u></span></div><div class="gs-skel"><i></i><span><b></b><u></u></span></div>`;
  $("#gsSeenCount").textContent = $("#gsSeenN").textContent || "…";
  $("#gsSeenBk").classList.add("show"); $("#gsSeenSheet").classList.add("open");
  const id = s.id;
  try {
    const [views, rx] = await Promise.all([loadViews(id), F.getDocs(F.collection(db(), "chats", S.gid, "stories", id, "reactions")).then((x) => new Map(x.docs.map((d) => [d.id, d.data().emoji]))).catch(() => new Map())]);
    if (cur()?.id !== id) return;
    $("#gsSeenCount").textContent = views.length; $("#gsSeenN").textContent = views.length;
    list.innerHTML = views.length ? views.map((v) => `<div class="gs-row" role="button" tabindex="0" data-uid="${esc(v.uid)}" data-name="${esc(v.name || "Member")}" data-photo="${esc(v.photo || "")}"><img src="${esc(avatarFor(v.name, v.photo))}" alt=""><span><b>${esc(v.name || "Member")}</b><small>Seen ${ago(v.viewedAt)}</small></span>${rx.get(v.uid) ? `<em>${esc(rx.get(v.uid))}</em>` : ""}<i class="material-symbols-outlined" aria-hidden="true">chat</i></div>`).join("") : `<p class="gs-empty">No views yet</p>`;
  } catch (e) { list.innerHTML = `<p class="gs-empty">Could not load views</p>`; }
}
function closeSeen() { const sh = $("#gsSeenSheet"); if (!sh || !sh.classList.contains("open")) return; sh.classList.remove("open"); $("#gsSeenBk").classList.remove("show"); hold(false); }
async function openChatWith(e) {
  const row = e.target.closest(".gs-row"); if (!row || !me()) return;
  const uid = row.dataset.uid, target = { uid, userFullname: row.dataset.name, profileImage: row.dataset.photo, isGroup: false };
  closeSeen(); closeViewer();
  try { await window.netChatOpenConversation?.(target, [me(), uid].sort().join("_"), { focus: true }); } catch (err) { console.warn("GROUP STORIES: chat failed:", err); toast("Could not open the chat"); }
}
async function deleteCurrent() {
  const s = cur(); if (!s || s.uid !== me()) return;
  $("#gsConfirm").hidden = true;
  try {
    await F.deleteDoc(F.doc(db(), "chats", S.gid, "stories", s.id));
    S.stories = S.stories.filter((x) => x.id !== s.id); S.q = S.q.filter((x) => x.id !== s.id);
    toast("Story deleted"); render();
    if (!S.q.length) closeViewer(); else { hold(false); show(Math.min(S.idx, S.q.length - 1)); }
  } catch (e) { console.warn("GROUP STORIES: delete failed:", e?.code || e); toast("Could not delete the story"); hold(false); }
}

/* ------------------------------------------------------------------ composer */
const C = { mode: "media", items: [], at: 0, bg: 0, busy: false };
function buildCreate() {
  if ($("#gsCreate")) return $("#gsCreate");
  const el = document.createElement("div");
  el.id = "gsCreate"; el.className = "gs-create"; el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "Add group story");
  el.innerHTML = `<div class="gs-cwrap">
    <div class="gs-chead"><button type="button" class="gs-cancel" id="gsCCancel">Cancel</button><h2>Add Group Story</h2><button type="button" class="gs-post" id="gsCPost">Post</button></div>
    <div class="gs-cbody">
      <div class="gs-tabs" role="tablist"><button type="button" role="tab" data-m="media" class="on">Image / Video</button><button type="button" role="tab" data-m="text">Text Story</button></div>
      <div id="gsPanelMedia" class="gs-panel">
        <div class="gs-drop" id="gsDrop">
          <div class="gs-drop-prompt" id="gsPrompt"><div class="gs-drop-ic">${icon("add_photo_alternate")}</div><p>Upload Image or Video</p><small>JPG, PNG, GIF, MP4, WebM</small><label class="gs-choose">Choose File<input id="gsFile" type="file" accept="image/*,video/*" multiple hidden></label></div>
          <img id="gsPrevImg" alt="Preview" hidden><video id="gsPrevVid" autoplay loop muted playsinline hidden></video>
        </div>
        <div class="gs-strip" id="gsStrip" hidden></div>
        <input id="gsCaptionIn" type="text" maxlength="140" placeholder="Add a caption...">
      </div>
      <div id="gsPanelText" class="gs-panel" hidden>
        <div class="gs-text-prev" id="gsTextPrev"><p id="gsTextOut">Share an update with the group...</p></div>
        <textarea id="gsTextIn" rows="3" maxlength="180" placeholder="Type your story..."></textarea>
        <div class="gs-themes"><span>Gradient theme</span><div id="gsThemes">${GRADS.map((g, i) => `<button type="button" data-i="${i}" aria-label="Theme ${i + 1}" style="background:${g}" class="${i === 0 ? "on" : ""}"></button>`).join("")}</div></div>
      </div>
      <div class="gs-up" id="gsUp" hidden><div class="gs-up-bar"><i id="gsUpBar"></i></div><small id="gsUpTxt">Uploading… 0%</small></div>
    </div></div>`;
  document.body.appendChild(el);
  $("#gsCCancel", el).addEventListener("click", closeCreate);
  $("#gsCPost", el).addEventListener("click", publish);
  $$(".gs-tabs button", el).forEach((b) => b.addEventListener("click", () => setMode(b.dataset.m)));
  $("#gsFile", el).addEventListener("change", (e) => { pickFiles([...(e.target.files || [])]); e.target.value = ""; });
  $("#gsStrip", el).addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b || C.busy) return; if (b.dataset.add !== undefined) return $("#gsFile", el).click(); if (b.dataset.drop !== undefined) return dropItem(); C.at = +b.dataset.at; showItemAt(); });
  $("#gsCaptionIn", el).addEventListener("input", (e) => { if (C.items[C.at]) C.items[C.at].caption = e.target.value; });
  $("#gsTextIn", el).addEventListener("input", (e) => { $("#gsTextOut", el).textContent = e.target.value.trim() || "Share an update with the group..."; });
  $("#gsThemes", el).addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; C.bg = +b.dataset.i; $$("#gsThemes button", el).forEach((x) => x.classList.toggle("on", x === b)); $("#gsTextPrev", el).style.background = GRADS[C.bg]; });
  $("#gsTextPrev", el).style.background = GRADS[0];
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && el.classList.contains("active") && !C.busy) closeCreate(); });
  return el;
}
function setMode(m) { C.mode = m; const el = $("#gsCreate"); $$(".gs-tabs button", el).forEach((b) => b.classList.toggle("on", b.dataset.m === m)); $("#gsPanelMedia", el).hidden = m !== "media"; $("#gsPanelText", el).hidden = m !== "text"; }
function resetCreate() {
  const el = $("#gsCreate"); if (!el) return;
  C.items.forEach((x) => URL.revokeObjectURL(x.url)); Object.assign(C, { items: [], at: 0, bg: 0, busy: false }); $("#gsStrip", el).hidden = true;
  $("#gsPrevImg", el).hidden = true; $("#gsPrevVid", el).hidden = true; $("#gsPrevVid", el).removeAttribute("src"); $("#gsPrevImg", el).removeAttribute("src"); $("#gsPrompt", el).hidden = false;
  $("#gsFile", el).value = ""; $("#gsCaptionIn", el).value = ""; $("#gsTextIn", el).value = ""; $("#gsTextOut", el).textContent = "Share an update with the group...";
  $$("#gsThemes button", el).forEach((x, i) => x.classList.toggle("on", i === 0)); $("#gsTextPrev", el).style.background = GRADS[0];
  $("#gsUp", el).hidden = true; $("#gsCPost", el).disabled = false; setMode("media");
}
function openCreate() {
  if (!S.gid) return; if (!canPost()) return toast("Only admins can post in this group.");
  const el = buildCreate(); resetCreate(); el.classList.add("active"); document.documentElement.classList.add("gs-lock");
}
function closeCreate() { const el = $("#gsCreate"); if (!el || C.busy) return; el.classList.remove("active"); resetCreate(); if (!S.open) document.documentElement.classList.remove("gs-lock"); }
/* Up to 10 photos or videos, each with its own caption. */
function pickFiles(files) {
  if (C.busy || !files.length) return;
  if (C.items.length + files.length > 10) return toast("Choose up to 10 photos or videos.");
  for (const file of files) {
    const isVid = file.type.startsWith("video/");
    if (!isVid && !file.type.startsWith("image/")) { toast("Choose a photo or a video."); continue; }
    if (isVid && file.size > 60 * 1024 * 1024) { toast("That video is too large. Choose one under 60 MB."); continue; }
    C.items.push({ file, url: URL.createObjectURL(file), caption: "" });
    C.at = C.items.length - 1;
  }
  showItemAt();
}
function dropItem() {
  const [gone] = C.items.splice(C.at, 1); if (gone) URL.revokeObjectURL(gone.url);
  C.at = Math.max(0, Math.min(C.at, C.items.length - 1)); showItemAt();
}
function showItemAt() {
  const el = $("#gsCreate"), item = C.items[C.at], img = $("#gsPrevImg", el), vid = $("#gsPrevVid", el), strip = $("#gsStrip", el);
  const isVid = !!item && item.file.type.startsWith("video/");
  $("#gsPrompt", el).hidden = !!item; img.hidden = !item || isVid; vid.hidden = !isVid;
  if (item && !isVid) img.src = item.url; else img.removeAttribute("src");
  if (isVid) vid.src = item.url; else vid.removeAttribute("src");
  $("#gsCaptionIn", el).value = item?.caption || "";
  strip.hidden = !item;
  strip.innerHTML = C.items.map((x, i) => `<button type="button" data-at="${i}" class="${i === C.at ? "on" : ""}" aria-label="Item ${i + 1}">${x.file.type.startsWith("video/") ? icon("movie") : `<img src="${x.url}" alt="">`}</button>`).join("")
    + `<button type="button" data-add aria-label="Add more">${icon("add")}</button><button type="button" data-drop aria-label="Remove this one">${icon("delete")}</button>`;
}
async function publish() {
  if (C.busy) return; const uid = me(), el = $("#gsCreate"), d = window.netChatUserData || {};
  if (!uid || !S.gid) return toast("Please wait for NetChat to finish signing you in.");
  const base = { uid, name: String(d.userFullname || "Member").slice(0, 80), photo: String(d.profileImage || "").slice(0, 500), createdAt: F.serverTimestamp(), expiresAt: new Date(Date.now() + DAY) };
  let data;
  if (C.mode === "text") {
    const text = $("#gsTextIn", el).value.trim(); if (!text) return toast("Write something first");
    data = { ...base, type: "text", text: text.slice(0, 180), background: C.bg };
  } else {
    if (!C.items.length) return toast("Choose a photo or video first");
    data = null;
  }
  C.busy = true; $("#gsCPost", el).disabled = true;
  const up = $("#gsUp", el), bar = $("#gsUpBar", el), txt = $("#gsUpTxt", el);
  try {
    const col = F.collection(db(), "chats", S.gid, "stories");
    if (data) await F.addDoc(col, data);
    else {
      if (!window.netChatUploadMedia) throw new Error("Uploader is not ready yet");
      up.hidden = false;
      const total = C.items.length;
      // One at a time: what has posted leaves the list, so tapping Post again never posts it twice.
      for (let n = 1; C.items.length; n++) {
        const item = C.items[0], label = total > 1 ? ` ${n} of ${total}` : "";
        bar.style.width = "0%"; txt.textContent = `Uploading${label}… 0%`;
        const up1 = await window.netChatUploadMedia(item.file, (p) => { bar.style.width = p + "%"; txt.textContent = `Uploading${label}… ${p}%`; });
        const story = { ...base, type: item.file.type.startsWith("video/") ? "video" : "image", mediaUrl: up1.url, mime: String(item.file.type || "").slice(0, 100) };
        const cap = item.caption.trim(); if (cap) story.caption = cap.slice(0, 140);
        await F.addDoc(col, story);
        URL.revokeObjectURL(item.url); C.items.shift(); C.at = 0; showItemAt();
      }
    }
    C.busy = false; closeCreate(); toast("Posted to the group");
  } catch (e) {
    console.warn("GROUP STORIES: post failed:", e?.code || e);
    C.busy = false; $("#gsCPost", el).disabled = false; up.hidden = true;
    toast(e?.code === "permission-denied" ? "Group stories need the updated firestore.rules to be published." : `Could not post story${e?.message ? ": " + e.message : ""}`);
  }
}

window.netChatGroupStories = { attach, detach, open: openViewer, openCreate };
