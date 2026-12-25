/* Voice-message player for private and group chats. */
const body = document.getElementById("chatMessagesBody"), photos = new Map();
const clock = (v) => `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, "0")}`;
const total = (n, a) => (Number.isFinite(a.duration) && a.duration > 0 ? a.duration : Number(n.dataset.duration) || 0);
function paint(n) {
  const a = n.querySelector("audio"), t = total(n, a), pct = t ? Math.min(100, a.currentTime / t * 100) : 0;
  n.style.setProperty("--p", pct + "%");
  n.classList.toggle("playing", !a.paused || a.currentTime > 0);   // speed button replaces the photo
  n.querySelector("input").value = pct;
  n.querySelector("small").textContent = clock(a.paused && !a.currentTime ? t : a.currentTime) + (a.currentTime && t ? " / " + clock(t) : "");
  n.querySelector(".nx-voice-play span").textContent = a.paused ? "play_arrow" : "pause";
  n.querySelector(".nx-voice-play").setAttribute("aria-label", a.paused ? "Play voice message" : "Pause voice message");
}
function frame(n) { paint(n); const a = n.querySelector("audio"); if (!a.paused && n.isConnected) requestAnimationFrame(() => frame(n)); }
for (const type of ["play", "pause", "ended", "loadedmetadata", "timeupdate", "error"]) body?.addEventListener(type, (e) => {
  const n = e.target.closest?.(".nx-voice-note"); if (!n) return;
  if (type === "ended") e.target.currentTime = 0;
  if (type === "error") {
    const a = e.target, url = n.dataset.url || "";
    if (!n.dataset.alt && /res\.cloudinary\.com\/.+\/video\/upload\//.test(url)) {   // format this phone can't decode: ask Cloudinary for MP3
      n.dataset.alt = "1"; a.src = url.replace(/(\.\w+)?(\?.*)?$/, ".mp3"); a.load(); return;
    }
    n.querySelector("small").textContent = "Cannot play. Tap to retry."; return; }
  type === "play" ? frame(n) : paint(n);
}, true);
body?.addEventListener("click", (e) => {
  const n = e.target.closest(".nx-voice-note:not(.pending)"); if (!n) return;
  const a = n.querySelector("audio");
  if (e.target.closest(".nx-voice-speed")) { a.playbackRate = a.playbackRate >= 2 ? 1 : a.playbackRate + .5; e.target.closest(".nx-voice-speed").textContent = a.playbackRate + "×"; }
  if (!e.target.closest(".nx-voice-play")) return;
  body.querySelectorAll("audio").forEach((o) => { if (o !== a) o.pause(); });
  if (a.error) a.load();
  if (a.paused) a.play().catch(() => { n.querySelector("small").textContent = "Cannot play. Tap to retry."; }); else a.pause();
});
body?.addEventListener("input", (e) => {
  const n = e.target.closest(".nx-voice-note"); if (!n) return;
  const a = n.querySelector("audio"), t = total(n, a);
  if (t) { a.currentTime = e.target.value / 100 * t; paint(n); }
});
body?.addEventListener("touchstart", (e) => { if (e.target.closest(".nx-voice-line")) e.stopPropagation(); }, { capture: true, passive: true });
/* sender's profile picture */
async function photo(uid) {
  if (!photos.get(uid)) {
    const url = (await window.netChatGetSenderProfile?.(uid).catch(() => null))?.profileImage || "";
    if (url) photos.set(uid, url);
    return url;
  }
  return photos.get(uid);
}
function decorate() {
  body.querySelectorAll(".nx-voice-note:not([data-ready])").forEach(async (n) => {
    n.dataset.ready = "1";
    const row = n.closest("[data-message-id]"), me = window.netChatAuthUser?.uid;
    const uid = row?.dataset.senderUid || (row?.classList.contains("outgoing") ? me : "");
    const url = uid ? await photo(uid) : "";
    if (/^(https:|blob:)/.test(url)) { const img = new Image(); img.src = url; img.alt = ""; n.querySelector(".nx-voice-face").replaceChildren(img); }
  });
}
if (body) new MutationObserver(decorate).observe(body, { childList: true, subtree: true });
