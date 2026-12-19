/* ============================================================
   NETCHAT — VERA AI  (rebuilt)
   Own composer (no longer borrows the chat composer), multiple conversations, attachments, voice, generated images,
   confirmed NetChat actions, usage meters, staff dashboard. Backend: Cloudflare Worker (see cloudflare-vera/).
   Now runs as its own page (veraai.html). Logic is unchanged from vera.js except where marked "veraai.html":
   how it is opened, how it returns to NetChat, and how NetChat-side actions are handed back to index.html.
   ============================================================ */
import { sessionReady } from "./veraai-session.js";   // veraai.html: signed-in session (same Firebase login as NetChat)
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
  const uid = () => window.netChatAuthUser?.uid || "guest";
  const K = { convs: () => `nx:vera:convs:${uid()}`, old: () => `nx:vera:history:${uid()}`, prefs: () => `nx:vera:settings:${uid()}` };
  const FEATURE_LABEL = { chat: "Everyday chat", reasoning: "Complex questions", research: "Deep research", document: "Files & images", code: "Code help", image: "Image creation", video: "Video", voice: "Voice typing" };
  const S = { convs: [], cur: null, busy: false, att: null, usage: null, limits: null, staff: false, ctl: null, listening: false, voiceMode: false, lastSend: null };
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || "null") ?? d; } catch { return d; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };
  const prefs = () => read(K.prefs(), {});
  const savePrefs = (p) => write(K.prefs(), { ...prefs(), ...p });
  const suggestionsOn = () => prefs().suggestions !== false;
  const speakOn = () => prefs().speak === true;
  const apiBase = () => { const u = String(window.NETCHAT_VERA_API_URL || "").trim().replace(/\/+$/, ""); return !u || /PASTE_YOUR|netlify/i.test(u) ? "" : u; };
  const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch {} };
  const rid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

  /* ---------------- conversations (stored on this device) ---------------- */
  function loadConvs() {
    let list = read(K.convs(), null);
    if (!list) { // migrate the old single-thread history once
      const old = read(K.old(), []);
      list = old.length ? [{ id: rid(), title: titleFrom(old.find((m) => m.role === "user")?.text), updated: Date.now(), messages: old.map((m) => ({ id: rid(), role: m.role === "user" ? "user" : "ai", text: m.text, time: m.time || Date.now() })) }] : [];
      if (list.length) write(K.convs(), list);
    }
    S.convs = list;
  }
  function persist() {
    const slim = S.convs.slice(0, 30).map((c) => ({ ...c, messages: c.messages.slice(-80).map((m) => { const { image, ...r } = m; return image ? { ...r, hadImage: true } : r; }) }));
    if (!write(K.convs(), slim)) { slim.length = Math.min(slim.length, 10); write(K.convs(), slim); }
  }
  const titleFrom = (t) => String(t || "New chat").replace(/\s+/g, " ").trim().slice(0, 48) || "New chat";
  const conv = () => S.convs.find((c) => c.id === S.cur);
  function newConv() { const c = { id: rid(), title: "New chat", updated: Date.now(), messages: [] }; S.convs.unshift(c); S.cur = c.id; return c; }

  /* ---------------- safe mini-markdown ---------------- */
  function md(text, sources) {
    const blocks = [];
    let t = String(text || "").replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => { blocks.push({ lang: lang.toLowerCase(), code: code.replace(/\n$/, "") }); return `\u0000B${blocks.length - 1}\u0000`; });
    t = esc(t);
    t = t.replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
    t = t.replace(/^#{1,3} +(.+)$/gm, "<h4>$1</h4>");
    t = t.replace(/\[(\d)\]/g, (m, n) => (sources || []).some((s) => s.n === Number(n)) ? `<a class="vera-cite" href="#" data-cite="${n}">${n}</a>` : m);
    t = t.replace(/^(?:[-*] .+(?:\n|$))+/gm, (m) => "<ul>" + m.trim().split("\n").map((l) => `<li>${l.replace(/^[-*] /, "")}</li>`).join("") + "</ul>");
    t = t.replace(/^(?:\d+\. .+(?:\n|$))+/gm, (m) => "<ol>" + m.trim().split("\n").map((l) => `<li>${l.replace(/^\d+\. /, "")}</li>`).join("") + "</ol>");
    t = t.replace(/\n{2,}/g, "<br><br>").replace(/\n/g, "<br>").replace(/(<\/(?:ul|ol|h4)>)<br>/g, "$1");
    return t.replace(/\u0000B(\d+)\u0000/g, (_, i) => {
      const b = blocks[+i], runnable = ["python", "py"].includes(b.lang);
      return `<div class="vera-code"><div class="vera-code-bar"><span>${esc(b.lang || "code")}</span><span><button type="button" data-copy>${icon("content_copy")}Copy</button>${runnable ? `<button type="button" data-run>${icon("play_arrow")}Run</button>` : ""}</span></div><pre><code>${esc(b.code)}</code></pre><div class="vera-run-out" hidden></div></div>`;
    });
  }

  /* ---------------- shell ---------------- */
  function shell() {
    if ($("#veraModal")) return;
    const m = document.createElement("div"); m.id = "veraModal"; m.className = "vera-modal"; m.setAttribute("aria-hidden", "true");
    m.innerHTML = `
    <section class="vera-shell" role="dialog" aria-modal="true" aria-labelledby="veraTitle">
      <header class="vera-head">
        <button class="vera-ib" id="veraClose" aria-label="Close Vera">${icon("arrow_back")}</button>
        <button class="vera-brand" id="veraBrand" type="button" aria-label="Open Vera usage">
          <span class="vera-logo"><img src="vera-logo.png" alt=""></span>
          <span class="vera-brand-t"><b id="veraTitle">Vera AI</b><small id="veraSub">Your NetChat assistant</small></span>
        </button>
        <button class="vera-ib" id="veraNew" aria-label="New conversation" title="New chat">${icon("edit_square")}</button>
        <button class="vera-ib" id="veraHist" aria-label="Conversation history" title="History">${icon("history")}</button>
        <button class="vera-ib" id="veraMore" aria-label="Vera settings" title="Settings">${icon("tune")}</button>
      </header>
      <div class="vera-banner" id="veraBanner" hidden></div>
      <main class="vera-body" id="veraBody" aria-live="polite"></main>
      <button class="vera-jump" id="veraJump" hidden aria-label="Jump to latest">${icon("keyboard_arrow_down")}</button>
      <footer class="vera-composer">
        <div class="vera-att" id="veraAtt" hidden></div>
        <div class="vera-bar">
          <button class="vera-ib" id="veraAttach" aria-label="Attach a file or photo" title="Attach">${icon("add_circle")}</button>
          <textarea id="veraInput" rows="1" placeholder="Ask Vera anything…" aria-label="Message Vera" enterkeyhint="send"></textarea>
          <button class="vera-ib" id="veraMic" aria-label="Voice input" title="Voice">${icon("mic")}</button>
          <button class="vera-send" id="veraSend" aria-label="Send">${icon("arrow_upward")}</button>
        </div>
        <input id="veraFile" type="file" hidden accept="image/*,.pdf,.txt,.md,.csv,.docx,.xlsx,.pptx">
        <div class="vera-foot">Vera can make mistakes. Outside AI services may process your requests.</div>
      </footer>
      <aside class="vera-panel" id="veraHistory" aria-hidden="true"></aside>
      <aside class="vera-panel" id="veraSettings" aria-hidden="true"></aside>
      <aside class="vera-panel" id="veraAdmin" aria-hidden="true"></aside>
    </section>`;
    document.body.appendChild(m);
    $("#veraClose").onclick = () => goNetChat(); m.addEventListener("click", (e) => { if (e.target === m) goNetChat(); });
    $("#veraNew").onclick = () => { if (S.busy) return; newConv(); renderAll(); $("#veraInput").focus(); };
    $("#veraHist").onclick = openHistory; $("#veraMore").onclick = openSettings; $("#veraBrand").onclick = openSettings;
    $("#veraSend").onclick = () => (S.busy ? stop() : submit());
    $("#veraAttach").onclick = () => $("#veraFile").click();
    $("#veraFile").onchange = (e) => { pickFile(e.target.files?.[0]); e.target.value = ""; };
    $("#veraMic").onclick = toggleMic;
    const ta = $("#veraInput");
    ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 140) + "px"; syncSend(); });
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover:hover)").matches) { e.preventDefault(); submit(); } });
    const body = $("#veraBody");
    body.addEventListener("scroll", () => { $("#veraJump").hidden = body.scrollHeight - body.scrollTop - body.clientHeight < 240; });
    $("#veraJump").onclick = () => scrollEnd(true);
    body.addEventListener("click", onBodyClick);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("#veraModal")?.classList.contains("open")) { const p = $$(".vera-panel.open").pop(); p ? closePanel(p) : goNetChat(); } });
    window.addEventListener("online", () => banner()); window.addEventListener("offline", () => banner());
  }
  function banner() {
    const b = $("#veraBanner"); if (!b) return;
    const msg = !navigator.onLine ? "You're offline. Vera needs an internet connection." : !apiBase() ? "Vera's server isn't connected yet. The app owner needs to finish the Cloudflare setup (see cloudflare-vera/README)." : "";
    b.hidden = !msg; b.textContent = msg;
  }
  const syncSend = () => { const s = $("#veraSend"); if (!s) return; const has = $("#veraInput").value.trim() || S.att; s.classList.toggle("stop", S.busy); s.innerHTML = icon(S.busy ? "stop" : "arrow_upward"); s.disabled = !S.busy && !has; s.setAttribute("aria-label", S.busy ? "Stop" : "Send"); };

  function open() {
    shell(); loadConvs();
    if (!conv()) { const last = S.convs[0]; if (last && !last.messages.length) S.cur = last.id; else if (last && Date.now() - last.updated < 3600e3) S.cur = last.id; else newConv(); }
    $("#veraModal").classList.add("open"); $("#veraModal").setAttribute("aria-hidden", "false");
    document.body.classList.add("vera-open"); banner(); renderAll(); refreshMe(); setTimeout(() => $("#veraInput")?.focus(), 120);
  }
  function close() { const m = $("#veraModal"); if (!m) return; stop(); stopSpeak(); stopMic(true); $$(".vera-panel.open").forEach(closePanel); m.classList.remove("open"); m.setAttribute("aria-hidden", "true"); document.body.classList.remove("vera-open"); persist(); }
  window.netChatOpenVera = open;

  /* ---------------- veraai.html: going back to NetChat ----------------
     Plain "back" returns to the NetChat page the person came from (keeps the browser/WebView history tidy);
     opened directly (refresh, shortcut), it replaces this page with index.html. An `intent` asks NetChat to open a
     screen after it loads (vera-launcher.js on index.html performs it) — this is how the confirmed
     "open settings / open screen" actions still work now that Vera is a separate page. */
  const NETCHAT_HOME = "index.html";
  function cameFromNetChat() {
    try { const r = new URL(document.referrer); return r.origin === location.origin && /(^|\/)(index\.html)?$/.test(r.pathname) && history.length > 1; } catch { return false; }
  }
  function goNetChat(intent) {
    try { close(); } catch {}   // stops requests/voice and saves conversations first
    if (intent) { location.href = NETCHAT_HOME + "?vera_open=" + encodeURIComponent(JSON.stringify(intent)); return; }
    if (cameFromNetChat()) history.back(); else location.replace(NETCHAT_HOME);
  }

  /* ---------------- rendering ---------------- */
  const STARTERS = [
    ["school", "Explain a school topic", "Explain photosynthesis in simple words, then quiz me."],
    ["photo_camera", "Summarise my notes", "I'll upload photos of my notes. Please summarise them and make flashcards."],
    ["image", "Create an image", "Generate an image of a futuristic city at sunset."],
    ["settings", "Change a NetChat setting", "Turn off my typing indicator."],
    ["help", "How do I use NetChat?", "How do I create a group in NetChat?"],
    ["travel_explore", "Research a topic", "Research the latest news about renewable energy and cite sources."]
  ];
  function renderAll() {
    const body = $("#veraBody"); body.innerHTML = ""; const c = conv();
    if (!c || !c.messages.length) {
      body.innerHTML = `<div class="vera-welcome"><div class="vera-big-logo"><img src="vera-logo.png" alt=""></div><h2>How can I help?</h2><p>Ask anything, upload schoolwork or a photo of your notes, create images, or ask me to change supported NetChat settings.</p></div><div class="vera-starters">${STARTERS.map(([i, t, p]) => `<button type="button" class="vera-starter" data-prompt="${esc(p)}">${icon(i)}<span>${esc(t)}</span></button>`).join("")}</div>`;
      $$(".vera-starter", body).forEach((b) => b.onclick = () => { $("#veraInput").value = b.dataset.prompt; $("#veraInput").dispatchEvent(new Event("input")); submit(); });
    } else c.messages.forEach((m) => body.appendChild(msgEl(m)));
    $("#veraSub").textContent = c?.messages.length ? titleFrom(c.title) : "Your NetChat assistant";
    syncSend(); renderAtt(); scrollEnd();
  }
  function msgEl(m) {
    const w = document.createElement("div"); w.className = `vera-msg ${m.role}`; w.dataset.id = m.id;
    if (m.role === "system") { w.innerHTML = `<div class="vera-sys">${esc(m.text)}</div>`; return w; }
    let h = "";
    if (m.att) h += `<div class="vera-attchip">${icon(/image/.test(m.att.type || "") ? "image" : "description")}<span>${esc(m.att.name)}</span></div>`;
    if (m.thumb) h += `<img class="vera-thumb" src="${esc(m.thumb)}" alt="Attached photo">`;
    if (m.text) h += `<div class="vera-bubble${m.error ? " err" : ""}">${m.role === "ai" ? md(m.text, m.sources) : esc(m.text).replace(/\n/g, "<br>")}</div>`;
    if (m.image) h += `<figure class="vera-gen"><img src="${esc(m.image)}" alt="Image created by Vera"><figcaption><button type="button" data-dl>${icon("download")}Save</button></figcaption></figure>`;
    else if (m.hadImage) h += `<div class="vera-gen-gone">${icon("image")}Image not kept on this device</div>`;
    if (m.sources?.length) h += `<div class="vera-sources"><b>Sources</b>${m.sources.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" id="src-${m.id}-${s.n}">${s.n}. ${esc(s.title || s.url)}</a>`).join("")}</div>`;
    if (m.notes?.length) h += `<div class="vera-note">${icon("info")}${esc(m.notes.join(" "))}</div>`;
    if (m.action && !m.actionDone) h += actionCard(m);
if (m.role === "ai") h += `<div class="vera-acts"><button type="button" data-act="copy" aria-label="Copy">${icon("content_copy")}</button><button type="button" data-act="speak" aria-label="Read aloud">${icon("volume_up")}</button>${!m.error ? `<button type="button" data-act="up" aria-label="Good answer"${m.fb === "up" ? " class=\"fb-on\"" : ""}${m.fb ? " disabled" : ""}>${icon("thumb_up")}</button><button type="button" data-act="down" aria-label="Bad answer"${m.fb === "down" ? " class=\"fb-on\"" : ""}${m.fb ? " disabled" : ""}>${icon("thumb_down")}</button>` : ""}${m.error ? `<button type="button" data-act="retry" class="retry">${icon("refresh")}Try again</button>` : ""}</div>`;

    w.innerHTML = h; return w;
  }
  const ACTION_TEXT = (a) => {
    const g = a.args;
    if (a.type === "set_privacy") { const L = { typing: "Typing indicator", readReceipts: "Read receipts", lastSeen: "Last seen", pfp: "Profile photo", grpInv: "Group invitations" }[g.key]; return typeof g.value === "boolean" ? `Turn ${L} ${g.value ? "on" : "off"}` : `Set ${L} to “${g.value}”`; }
    if (a.type === "set_local_setting") { const L = { msgNotif: "Message notifications", grpNotif: "Group message sounds", previews: "Chat-list previews", vibrate: "Vibration" }[g.key]; return typeof g.value === "boolean" ? `Turn ${L} ${g.value ? "on" : "off"} on this device` : `Set ${L} to “${g.value}” on this device`; }
    if (a.type === "open_settings") return `Open ${g.page[0].toUpperCase() + g.page.slice(1)} settings`;
    return `Open ${g.screen.replace("_", " ")}`;
  };
  function actionCard(m) {
    return `<div class="vera-action" data-mid="${m.id}"><div class="vera-action-t">${icon(m.action.needsConfirm ? "verified_user" : "open_in_new")}<span>${esc(ACTION_TEXT(m.action))}</span></div><div class="vera-action-b"><button type="button" class="ok" data-do>${m.action.needsConfirm ? "Confirm" : "Open"}</button>${m.action.needsConfirm ? `<button type="button" data-no>Cancel</button>` : ""}</div></div>`;
  }
  function scrollEnd(smooth) { const b = $("#veraBody"); if (b) b.scrollTo({ top: b.scrollHeight, behavior: smooth ? "smooth" : "auto" }); }
  function addMsg(m) {
    const c = conv() || newConv(); m = { id: rid(), time: Date.now(), ...m }; c.messages.push(m); c.updated = Date.now();
    if (c.title === "New chat" && m.role === "user" && m.text) c.title = titleFrom(m.text);
    S.convs.sort((a, b) => b.updated - a.updated);
    $(".vera-welcome, .vera-starters", $("#veraBody")) && renderAll();
    if (!$(`[data-id="${m.id}"]`)) $("#veraBody").appendChild(msgEl(m));
    $("#veraSub").textContent = titleFrom(c.title); scrollEnd(true); persist(); return m;
  }
  function replaceMsgEl(m) { const old = $(`[data-id="${m.id}"]`); const n = msgEl(m); old ? old.replaceWith(n) : $("#veraBody").appendChild(n); }
  function status(text) { $("#veraBusy")?.remove(); if (!text) return; const d = document.createElement("div"); d.id = "veraBusy"; d.className = "vera-status"; d.innerHTML = `<span class="vera-dots"><i></i><i></i><i></i></span><span>${esc(text)}</span>`; $("#veraBody").appendChild(d); scrollEnd(true); }

  /* ---------------- body clicks: copy/run/speak/retry/actions/cite ---------------- */
  async function onBodyClick(e) {
    const t = e.target;
    const cite = t.closest("[data-cite]"); if (cite) { e.preventDefault(); const mid = cite.closest(".vera-msg")?.dataset.id; $(`#src-${mid}-${cite.dataset.cite}`)?.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
    if (t.closest("[data-copy]")) { const code = t.closest(".vera-code").querySelector("code").textContent; try { await navigator.clipboard.writeText(code); toast("Copied"); } catch { toast("Couldn't copy"); } return; }
    if (t.closest("[data-run]")) return runPython(t.closest(".vera-code"));
    if (t.closest("[data-dl]")) { const a = document.createElement("a"); a.href = t.closest("figure").querySelector("img").src; a.download = "vera-image.jpg"; a.click(); return; }
    const act = t.closest("[data-act]"); const msgEl_ = t.closest(".vera-msg"); const m = conv()?.messages.find((x) => x.id === msgEl_?.dataset.id);
    if (act && m) {
  if (act.dataset.act === "copy") { try { await navigator.clipboard.writeText(m.text); toast("Copied"); } catch { toast("Couldn't copy"); } }
  if (act.dataset.act === "speak") speak(m.text, true);
  if (act.dataset.act === "retry") retry();

  if (act.dataset.act === "up" || act.dataset.act === "down") {
    vote(act.dataset.act, m, act);
    return;
  }

  return;
}
    
    
    
    const card = t.closest(".vera-action");
    if (card) { const am = conv()?.messages.find((x) => x.id === card.dataset.mid); if (!am) return; if (t.closest("[data-no]")) { am.actionDone = true; persist(); card.remove(); addMsg({ role: "system", text: "Cancelled. Nothing was changed." }); } else if (t.closest("[data-do]")) { t.closest("[data-do]").disabled = true; await executeAction(am); } }
    const fu = t.closest("[data-follow]"); if (fu) { $("#veraInput").value = fu.dataset.follow; $("#veraInput").dispatchEvent(new Event("input")); submit(); }
  }

  /* ---------------- NetChat actions (executed here, with the user's own permissions) ---------------- */
  async function executeAction(m) {
    const a = m.action, g = a.args;
    try {
      if (a.type === "set_privacy") {
        const ref = window.netChatUserRef || (window.netChatDoc && window.netChatDB && window.netChatDoc(window.netChatDB, "user", uid()));
        if (!ref || !window.netChatUpdateDoc) throw new Error("NetChat isn't ready yet.");
        await window.netChatUpdateDoc(ref, { [`privacy.${g.key}`]: g.value }); // resolves only after Firestore accepts it
        window.netChatUserData = window.netChatUserData || {}; window.netChatUserData.privacy = { ...(window.netChatUserData.privacy || {}), [g.key]: g.value };
        if (g.key === "typing" && g.value === false) window.netChatStopTyping?.();
        const inp = $(`.set-row[data-key="${g.key}"] input[type="checkbox"]`); if (inp && typeof g.value === "boolean") inp.checked = g.value;
        $$(`[data-chips="${g.key}"] .choice-chip`).forEach((c) => c.classList.toggle("on", c.dataset.val === g.value));
      } else if (a.type === "set_local_setting") {
        localStorage.setItem("nx:" + g.key, JSON.stringify(g.value));
        if (JSON.parse(localStorage.getItem("nx:" + g.key)) !== g.value) throw new Error("This device couldn't save the setting.");
        if (g.key === "previews") document.documentElement.classList.toggle("hide-chat-previews", g.value === false);
      } else if (a.type === "open_settings") {
        done(m, null); return goNetChat({ type: "settings", page: String(g.page || "") });   // veraai.html: settings live on index.html
      } else if (a.type === "open_screen") {
        // veraai.html: these screens live on index.html; vera-launcher.js opens them there (same buttons as before).
        if (!["new_group", "add_contact", "communities", "channels", "starred", "scheduled"].includes(g.screen)) throw new Error("I couldn't find that button on this screen.");
        done(m, null); return goNetChat({ type: "screen", screen: g.screen });
      }
      done(m, `Done — ${ACTION_TEXT(a)}. It's saved.`);
    } catch (err) { done(m, `I couldn't do that: ${err.message || "something went wrong"}. Nothing was changed.`, true); }
  }
  
  function done(m, msg, failed) { m.actionDone = true; persist(); replaceMsgEl(m); if (msg) addMsg({ role: "system", text: msg }); }
  async function vote(v, m, btn) {
    if (m.fb) return;
    m.fb = v; persist();
    const row = btn.closest(".vera-acts");
    row?.querySelectorAll("button").forEach((b) => { b.disabled = true; if (b.dataset.act === v) b.classList.add("fb-on"); });
    toast(v === "up" ? "Thanks for the feedback" : "Thanks — this will be reviewed");
    try {
      const prevUser = conv()?.messages.filter((x) => x.role === "user").pop();
      await fetch(apiBase() + "/v1/feedback", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await token() }, body: JSON.stringify({ vote: v, message: (prevUser?.text || "").slice(0, 1500), reply: (m.text || "").slice(0, 3000) }) });
    } catch {}
  }

  /* ---------------- sending ---------------- */
  async function token() { const u = window.netChatAuthUser; if (!u?.getIdToken) throw Object.assign(new Error("Please sign in to NetChat first."), { code: "auth" }); return u.getIdToken(); }
  function submit() {
    if (S.busy) return;
    const ta = $("#veraInput"), text = ta.value.trim(); if (!text && !S.att) return;
    const att = S.att; S.att = null; ta.value = ""; ta.style.height = "auto"; renderAtt();
    const m = addMsg({ role: "user", text: text || `Please look at ${att.name}.`, att: att ? { name: att.name, type: att.mimeType || "text/plain" } : null, thumb: att?.thumb || undefined });
    send(m.text, att);
  }
  async function send(text, att) {
    if (!apiBase()) return addMsg({ role: "ai", error: true, text: "Vera's server isn't connected yet. Ask the NetChat owner to finish the Cloudflare setup." });
    if (!navigator.onLine) return addMsg({ role: "ai", error: true, text: "You're offline. Please reconnect and try again." });
    S.busy = true; S.lastSend = { text, att }; syncSend(); stopSpeak();
    status(att ? "Reading your file…" : "Vera is thinking…");
    const c = conv(); const history = c.messages.slice(0, -1).filter((m) => (m.role === "user" || m.role === "ai") && m.text && !m.error).slice(-12).map((m) => ({ role: m.role === "ai" ? "assistant" : "user", content: m.text }));
    S.ctl = new AbortController();
    let timedOut = false; const tmo = setTimeout(() => { timedOut = true; S.ctl?.abort(); }, 90000);
    try {
      const idt = await token();
      const body = { message: text, history, requestId: rid(), suggestions: suggestionsOn() };
      if (att) body.attachment = att.text !== undefined ? { name: att.name, text: att.text } : { name: att.name, mimeType: att.mimeType, data: att.data };
      const r = await fetch(apiBase() + "/v1/chat", { method: "POST", signal: S.ctl.signal, headers: { "Content-Type": "application/json", Authorization: "Bearer " + idt }, body: JSON.stringify(body) });
      let j = {}; try { j = await r.json(); } catch {}
      status("");
      if (j.usage) setUsage(j.usage);
      if (!r.ok) {
        if (r.status === 429 && j.code === "limit") { addMsg({ role: "ai", error: false, text: j.error }); refreshMe(); }
        else if (r.status === 401) addMsg({ role: "ai", error: true, text: "Your NetChat session needs to refresh. Please close and reopen Vera, or sign in again." });
        else addMsg({ role: "ai", error: r.status >= 500 || r.status === 429, text: j.error || `Vera hit a problem (${r.status}).` });
      } else {
        const m = addMsg({ role: "ai", text: j.text || "I couldn't produce a response this time.", image: j.kind === "image" ? j.image : undefined, sources: j.sources, notes: j.notes, action: j.action || undefined });
        if (suggestionsOn() && j.kind !== "image") followups(m.text);
        if (speakOn() || S.voiceMode) speak(m.text);
      }
    } catch (err) {
      status("");
      if (err.name === "AbortError" && timedOut) addMsg({ role: "ai", error: true, text: "Vera took too long to answer. Nothing was used from your allowance — please try again." });
      else if (err.name === "AbortError") addMsg({ role: "system", text: "Stopped." });
      else addMsg({ role: "ai", error: true, text: err.code === "auth" ? err.message : "I couldn't reach Vera's server. Check your connection and try again." });
    } finally { clearTimeout(tmo); S.busy = false; S.ctl = null; syncSend(); }
  }
  function stop() { S.ctl?.abort(); }
  function retry() { if (S.busy || !S.lastSend) return; const c = conv(); const last = c.messages[c.messages.length - 1]; if (last?.role === "ai" && last.error) { c.messages.pop(); $(`[data-id="${last.id}"]`)?.remove(); } send(S.lastSend.text, S.lastSend.att); }
  function followups(text) {
    const q = []; const t = text.toLowerCase();
    if (/step|solve|equation/.test(t)) q.push("Show me another example"); if (/\bexplain|means|because/.test(t)) q.push("Explain it more simply"); q.push("Quiz me on this");
    if (!$("#veraBody")) return; const d = document.createElement("div"); d.className = "vera-follow"; d.innerHTML = q.slice(0, 3).map((x) => `<button type="button" data-follow="${esc(x)}">${esc(x)}</button>`).join(""); $("#veraBody").appendChild(d); scrollEnd(true);
  }

  /* ---------------- usage ---------------- */
  function setUsage(u) { S.usage = u; const el = $("#veraSettings.open .vera-usage"); if (el) el.innerHTML = usageHTML(); }
  async function refreshMe() {
    if (!apiBase() || !navigator.onLine) return;
    try { const r = await fetch(apiBase() + "/v1/me", { headers: { Authorization: "Bearer " + await token() } }); if (r.ok) { const j = await r.json(); S.usage = j.usage; S.limits = j.limits; S.staff = !!j.staff; } } catch {}
  }
  function usageHTML() {
    if (!S.usage || !S.limits) return `<p class="vera-muted">Usage will appear once Vera is connected.</p>`;
    return Object.keys(FEATURE_LABEL).map((f) => {
      const lim = S.limits[f]; if (!lim) return ""; const used = S.usage[f]?.day || 0;
      if (lim.day <= 0) return `<div class="vera-meter off"><span>${FEATURE_LABEL[f]}</span><em>Not available yet</em></div>`;
      const pct = Math.min(100, Math.round(used / lim.day * 100));
      return `<div class="vera-meter"><span>${FEATURE_LABEL[f]}</span><em>${used} / ${lim.day} today</em><i><b style="width:${pct}%" class="${pct >= 100 ? "full" : ""}"></b></i></div>`;
    }).join("") + `<p class="vera-muted">Daily allowances reset at midnight UTC. Monthly caps also apply.</p>`;
  }

  /* ---------------- files ---------------- */
  const readB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1] || ""); r.onerror = rej; r.readAsDataURL(blob); });
  async function downscale(file, max = 1600) {
    const bmp = await createImageBitmap(file).catch(() => null); if (!bmp) throw new Error("That image couldn't be opened.");
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height)), cv = document.createElement("canvas"); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height); const url = cv.toDataURL("image/jpeg", 0.85);
    const tcv = document.createElement("canvas"); tcv.width = 96; tcv.height = Math.round(96 * cv.height / cv.width); tcv.getContext("2d").drawImage(cv, 0, 0, tcv.width, tcv.height);
    return { data: url.split(",")[1], thumb: tcv.toDataURL("image/jpeg", 0.6) };
  }
  async function unzip(buf, want) {
    const v = new DataView(buf), u8 = new Uint8Array(buf); let e = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error("That file isn't a valid Office document."); const n = v.getUint16(e + 10, true); let p = v.getUint32(e + 16, true); const out = {};
    for (let k = 0; k < n; k++) {
      const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), el = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl)); p += 46 + nl + el + cl;
      if (!want(name)) continue; const lh = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true); const raw = u8.subarray(lh, lh + csize);
      out[name] = method === 0 ? new TextDecoder().decode(raw) : await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    }
    return out;
  }
  const xmlText = (x, tag, sep) => [...x.matchAll(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "g"))].map((m) => m[1]).join(sep).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  async function officeText(file) {
    const buf = await file.arrayBuffer(), ext = file.name.split(".").pop().toLowerCase();
    if (ext === "docx") { const f = await unzip(buf, (n) => n === "word/document.xml"); return (f["word/document.xml"] || "").split("</w:p>").map((p) => xmlText(p, "w:t", "")).join("\n"); }
    if (ext === "pptx") { const f = await unzip(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)); return Object.keys(f).sort((a, b) => a.match(/\d+/)[0] - b.match(/\d+/)[0]).map((k, i) => `--- Slide ${i + 1} ---\n` + xmlText(f[k], "a:t", "\n")).join("\n"); }
    if (ext === "xlsx") {
      const f = await unzip(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
      const ss = [...(f["xl/sharedStrings.xml"] || "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1], "t", ""));
      return Object.keys(f).filter((k) => k.startsWith("xl/worksheets")).map((k, i) => `--- Sheet ${i + 1} ---\n` + [...f[k].matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => [...r[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => { const val = /<v>([^<]*)<\/v>/.exec(c[2] || "")?.[1] ?? ""; return /t="s"/.test(c[1]) ? ss[+val] ?? "" : val; }).join("\t")).join("\n")).join("\n");
    }
    throw new Error("Unsupported Office file.");
  }
  async function pickFile(file) {
    if (!file) return;
    const maxMB = S.limits?.upload_mb || 4;
    try {
      const ext = file.name.split(".").pop().toLowerCase();
      if (file.type.startsWith("image/")) { const d = await downscale(file); if (d.data.length * 0.75 > maxMB * 1048576) throw new Error(`Photos can be up to ${maxMB} MB.`); S.att = { name: file.name, mimeType: "image/jpeg", ...d }; }
      else if (file.size > maxMB * 1048576) throw new Error(`Files can be up to ${maxMB} MB.`);
      else if (ext === "pdf" || file.type === "application/pdf") S.att = { name: file.name, mimeType: "application/pdf", data: await readB64(file) };
      else if (["txt", "md", "csv"].includes(ext)) S.att = { name: file.name, text: (await file.text()).slice(0, 120000) };
      else if (["docx", "xlsx", "pptx"].includes(ext)) { const t = (await officeText(file)).trim(); if (!t) throw new Error("I couldn't find any text in that file."); S.att = { name: file.name, text: t.slice(0, 120000) }; }
      else throw new Error("I can read photos, PDF, TXT, CSV, DOCX, XLSX and PPTX files.");
      renderAtt(); syncSend(); $("#veraInput").focus();
    } catch (err) { S.att = null; renderAtt(); addMsg({ role: "system", text: err.message || "I couldn't read that file." }); }
  }
  function renderAtt() { const a = $("#veraAtt"); if (!a) return; a.hidden = !S.att; if (!S.att) { a.innerHTML = ""; return; } a.innerHTML = `${S.att.thumb ? `<img src="${esc(S.att.thumb)}" alt="">` : icon("description")}<span>${esc(S.att.name)}</span><button type="button" aria-label="Remove attachment">${icon("close")}</button>`; $("button", a).onclick = () => { S.att = null; renderAtt(); syncSend(); }; }

  /* ---------------- voice ---------------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; let rec = null;
  let mr = null, mrStream = null, mrTimer = null, mrDiscard = false;
  function toggleMic() {
    if (S.listening) return stopMic();
    if (SR) return startSR();
    if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder && apiBase()) return startRecording();
    toast("Voice typing isn't available in this view. Tap the microphone on your keyboard to dictate instead.");
  }
  function micState(on) { S.listening = on; $("#veraMic")?.classList.toggle("on", on); if ($("#veraMic")) $("#veraMic").setAttribute("aria-label", on ? "Stop voice input" : "Voice input"); }
  function startSR() {
    rec = new SR(); rec.lang = navigator.language || "en-US"; rec.interimResults = true; rec.continuous = false;
    const base = $("#veraInput").value; rec.onresult = (e) => { const t = [...e.results].map((r) => r[0].transcript).join(""); $("#veraInput").value = (base ? base + " " : "") + t; $("#veraInput").dispatchEvent(new Event("input")); };
    rec.onend = () => { micState(false); if (S.voiceMode && $("#veraInput").value.trim()) submit(); }; rec.onerror = (e) => { micState(false); if (e.error === "not-allowed") toast("Microphone permission is off for NetChat."); };
    try { rec.start(); micState(true); } catch { toast("Couldn't start the microphone."); }
  }
  // Fallback for Android WebView (no built-in speech recognition): record a short clip and let the server's Whisper turn it into text.
  async function startRecording() {
    try { mrStream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return toast("Microphone permission is off for NetChat."); }
    const chunks = []; mrDiscard = false;
    try { mr = new MediaRecorder(mrStream); } catch { mrStream.getTracks().forEach((t) => t.stop()); return toast("This device can't record audio here."); }
    mr.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    mr.onstop = async () => {
      clearTimeout(mrTimer); mrStream?.getTracks().forEach((t) => t.stop()); micState(false);
      if (mrDiscard || !chunks.length) return;
      const blob = new Blob(chunks, { type: mr.mimeType || "audio/webm" });
      if (blob.size > 3 * 1048576) return toast("That recording is too long. Try a shorter one.");
      status("Turning your voice into text…"); $("#veraMic").disabled = true;
      try {
        const r = await fetch(apiBase() + "/v1/transcribe", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await token() }, body: JSON.stringify({ audio: await readB64(blob) }) });
        const j = await r.json().catch(() => ({}));
        if (j.usage) setUsage(j.usage);
        if (!r.ok) toast(j.error || "Voice typing didn't work.");
        else if (!j.text) toast("I couldn't hear anything. Try again a bit closer to the microphone.");
        else { const ta = $("#veraInput"); ta.value = (ta.value ? ta.value + " " : "") + j.text; ta.dispatchEvent(new Event("input")); ta.focus(); }
      } catch { toast("Couldn't reach Vera's server for voice typing."); }
      finally { status(""); const m = $("#veraMic"); if (m) m.disabled = false; }
    };
    mr.start(); micState(true); mrTimer = setTimeout(() => { if (mr?.state === "recording") mr.stop(); }, 45000);
  }
  function stopMic(discard) {
    try { rec?.stop(); } catch {}
    if (mr && mr.state === "recording") { mrDiscard = !!discard; try { mr.stop(); } catch {} } else micState(false);
  }
  function speak(text, force) {
    if (!("speechSynthesis" in window)) return force && toast("This device can't read aloud.");
    stopSpeak(); const clean = String(text).replace(/```[\s\S]*?```/g, " code block ").replace(/[*_`#>]/g, "").replace(/\[\d\]/g, "").slice(0, 1800);
    const u = new SpeechSynthesisUtterance(clean); u.lang = navigator.language || "en-US"; u.onend = () => { if (S.voiceMode && SR) toggleMic(); }; speechSynthesis.speak(u);
  }
  function stopSpeak() { try { speechSynthesis.cancel(); } catch {} }

  /* ---------------- Python (Pyodide) in a locked-down sandbox iframe: no storage, no NetChat session, network only to the CDN ---------------- */
  const PY_DOC = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src https://cdn.jsdelivr.net 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src https://cdn.jsdelivr.net https://pypi.org https://files.pythonhosted.org;"><script src="https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js"></script><script>
let py; addEventListener('message', async (e) => { const { id, code } = e.data || {}; try { py = py || await loadPyodide(); let out = ''; py.setStdout({ batched: (s) => out += s + '\\n' }); py.setStderr({ batched: (s) => out += s + '\\n' }); const r = await py.runPythonAsync(code); parent.postMessage({ id, ok: true, out: out + (r !== undefined && r !== null ? String(r) : '') }, '*'); } catch (err) { parent.postMessage({ id, ok: false, out: String(err.message || err) }, '*'); } });
parent.postMessage({ ready: true }, '*');</script>`;
  function runPython(box) {
    const out = $(".vera-run-out", box), code = $("code", box).textContent; out.hidden = false; out.textContent = "Starting Python (first run downloads about 10 MB)…";
    const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.style.display = "none"; f.srcdoc = PY_DOC; document.body.appendChild(f);
    const id = rid(); let finished = false; const finish = (t, ok) => { if (finished) return; finished = true; clearTimeout(timer); window.removeEventListener("message", onMsg); f.remove(); out.textContent = t || "(no output)"; out.classList.toggle("err", !ok); };
    const timer = setTimeout(() => finish("Stopped: the program took longer than 20 seconds.", false), 20000);
    const onMsg = (e) => { if (e.source !== f.contentWindow) return; if (e.data?.ready) f.contentWindow.postMessage({ id, code }, "*"); else if (e.data?.id === id) finish(e.data.out, e.data.ok); };
    window.addEventListener("message", onMsg);
  }

  /* ---------------- side panels ---------------- */
  function openPanel(id, html) { const p = $(id); p.innerHTML = html; p.classList.add("open"); p.setAttribute("aria-hidden", "false"); return p; }
  function closePanel(p) { p.classList.remove("open"); p.setAttribute("aria-hidden", "true"); }
  const phead = (t, sub) => `<header class="vera-phead"><button class="vera-ib" data-back aria-label="Back">${icon("arrow_back")}</button><div><b>${esc(t)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div></header>`;
  const ago = (t) => { const s = (Date.now() - t) / 1000; return s < 60 ? "Just now" : s < 3600 ? Math.floor(s / 60) + " min ago" : s < 86400 ? Math.floor(s / 3600) + " h ago" : new Date(t).toLocaleDateString(); };
  function openHistory() {
    const list = S.convs.filter((c) => c.messages.length);
    const p = openPanel("#veraHistory", `${phead("Conversations", "Stored on this device")}<div class="vera-pbody">${list.length ? list.map((c) => `<div class="vera-conv ${c.id === S.cur ? "cur" : ""}" data-id="${c.id}"><button type="button" class="vera-conv-open"><b>${esc(c.title)}</b><small>${ago(c.updated)} · ${c.messages.length} messages</small></button><button type="button" class="vera-ib" data-del aria-label="Delete conversation">${icon("delete")}</button></div>`).join("") : `<p class="vera-muted center">No conversations yet.</p>`}</div>`);
    $("[data-back]", p).onclick = () => closePanel(p);
    $$(".vera-conv", p).forEach((row) => { $(".vera-conv-open", row).onclick = () => { S.cur = row.dataset.id; closePanel(p); renderAll(); }; $("[data-del]", row).onclick = () => { if (!confirm("Delete this conversation?")) return; S.convs = S.convs.filter((c) => c.id !== row.dataset.id); if (S.cur === row.dataset.id) { S.cur = null; newConv(); renderAll(); } persist(); openHistory(); }; });
  }
  function openSettings() {
    refreshMe().then(() => { const el = $("#veraSettings .vera-usage"); if (el) el.innerHTML = usageHTML(); });
    const d = window.netChatUserData || {}, u = window.netChatAuthUser;
    const photo = d.profileImage || u?.photoURL || $("#myAvatarImg")?.src || $("#profileImage")?.src || "default-avatar.png";
    const sw = (id, label, sub, on) => `<label class="vera-row"><span class="vera-rt"><b>${label}</b><small>${sub}</small></span><span class="vera-switch"><input id="${id}" type="checkbox" ${on ? "checked" : ""}><i></i></span></label>`;
    const p = openPanel("#veraSettings", `${phead("Vera settings", "Customize your Vera experience")}<div class="vera-pbody">
      <div class="vera-profile"><img src="${esc(photo)}" alt=""><div><b>${esc(d.userFullname || u?.displayName || "NetChat user")}</b><small>${esc(d.netChatID ? "@" + d.netChatID : u?.email || "")}</small></div></div>
      <div class="vera-sec">Your allowance</div><div class="vera-usage">${usageHTML()}</div>
      <div class="vera-sec">Preferences</div>
      ${sw("vsSug", "Follow-up suggestions", "Vera suggests useful next questions", suggestionsOn())}
      ${sw("vsSpeak", "Read replies aloud", "Uses your phone's own voice", speakOn())}
      ${SR ? sw("vsVoice", "Voice conversation", "Vera listens after speaking", S.voiceMode) : ""}
      <div class="vera-sec">Privacy</div>
      <div class="vera-card">Vera sends your message, recent turns of this conversation and any file you attach to an outside AI service to answer. Services are chosen automatically and may change. Don't share passwords. Conversations are kept only on this device.</div>
      <button class="vera-row danger" id="vsClear"><span class="vera-rt"><b>Delete all Vera conversations</b><small>Removes them from this device</small></span></button>
      ${S.staff ? `<div class="vera-sec">Staff</div><button class="vera-row" id="vsAdmin"><span class="vera-rt"><b>Vera control panel</b><small>Providers, limits and errors</small></span>${icon("chevron_right")}</button>` : ""}
    </div>`);
    $("[data-back]", p).onclick = () => closePanel(p);
    $("#vsSug").onchange = (e) => { savePrefs({ suggestions: e.target.checked }); };
    $("#vsSpeak").onchange = (e) => { savePrefs({ speak: e.target.checked }); if (!e.target.checked) stopSpeak(); };
    $("#vsVoice")?.addEventListener("change", (e) => { S.voiceMode = e.target.checked; if (S.voiceMode) { savePrefs({ speak: true }); $("#vsSpeak").checked = true; } });
    $("#vsClear").onclick = () => { if (!confirm("Delete all your Vera conversations on this device?")) return; S.convs = []; S.cur = null; try { localStorage.removeItem(K.old()); } catch {} newConv(); persist(); renderAll(); closePanel(p); };
    $("#vsAdmin")?.addEventListener("click", openAdmin);
  }

  /* ---------------- staff control panel (server verifies the role on every call) ---------------- */
  async function adminCall(path, body) { const r = await fetch(apiBase() + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await token() }, body: body ? JSON.stringify(body) : undefined }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || "Request failed (" + r.status + ")"); return j; }
  async function openAdmin() {
    const p = openPanel("#veraAdmin", `${phead("Vera control panel", "Staff only")}<div class="vera-pbody"><p class="vera-muted center">Loading…</p></div>`); $("[data-back]", p).onclick = () => closePanel(p);
    try {
      const s = await adminCall("/v1/admin/state");
      const prov = s.providers.map((x) => `<div class="vera-prov"><div><b>${esc(x.label)}</b><small>${x.cost === "paid" ? "Paid — off unless you enable it" : "Free tier"} · ${x.keyless ? "no key needed" : x.configured ? "key set" : "no key"}${x.cooldownUntil ? " · cooling down" : ""} · ok ${x.ok} / failed ${x.fail}</small>${(x.models || []).filter((m) => m.cooldownUntil).map((m) => `<small class="bad">${esc(m.model)} benched until ${new Date(m.cooldownUntil).toLocaleString()}</small>`).join("")}${x.lastError ? `<small class="bad">${esc(x.lastError)}</small>` : ""}</div><label class="vera-switch"><input type="checkbox" data-prov="${x.id}" data-paid="${x.cost === "paid"}" ${x.enabled ? "checked" : ""} ${x.configured ? "" : "disabled"}><i></i></label></div>`).join("");
      const lim = Object.keys(FEATURE_LABEL).map((f) => `<div class="vera-lim"><span>${FEATURE_LABEL[f]}</span><input type="number" min="0" data-lim="${f}" data-k="day" value="${s.limits[f].day}" aria-label="${FEATURE_LABEL[f]} per day"><input type="number" min="0" data-lim="${f}" data-k="month" value="${s.limits[f].month}" aria-label="${FEATURE_LABEL[f]} per month"></div>`).join("");
      $(".vera-pbody", p).innerHTML = `<div class="vera-sec">Providers</div>${prov}<p class="vera-muted">API keys are stored as Cloudflare Worker secrets (never in this app). Add or change them in the Cloudflare dashboard (Worker → Settings → Variables and Secrets).</p>
        <div class="vera-sec">Provider tests</div><p class="vera-muted">Sends a tiny real request to each configured model (uses no user allowance) and updates provider health.</p><button class="vera-primary" id="admTest">Test providers now</button> <button class="vera-primary" id="admModels">Check model names</button><div id="admTestOut" class="vera-muted"></div>
        <div class="vera-sec">Safety switches</div>
        <label class="vera-row"><span class="vera-rt"><b>Pause Vera for everyone</b></span><span class="vera-switch"><input type="checkbox" id="kAll" ${s.flags.killAll ? "checked" : ""}><i></i></span></label>
        <label class="vera-row"><span class="vera-rt"><b>Turn off image creation</b></span><span class="vera-switch"><input type="checkbox" id="kImg" ${s.flags.killImage ? "checked" : ""}><i></i></span></label>
        <label class="vera-row"><span class="vera-rt"><b>Turn off deep research</b></span><span class="vera-switch"><input type="checkbox" id="kRes" ${s.flags.killResearch ? "checked" : ""}><i></i></span></label>
        <div class="vera-sec">Per-user limits (day · month)</div>${lim}
        <div class="vera-lim"><span>Max file size (MB)</span><input type="number" min="1" max="20" id="limMB" value="${s.limits.upload_mb}"><span></span></div>
        <div class="vera-lim"><span>Requests per minute</span><input type="number" min="1" max="120" id="limRPM" value="${s.limits.per_minute}"><span></span></div>
        <button class="vera-primary" id="admSave">Save changes</button><div id="admMsg" class="vera-muted center"></div>
        <div class="vera-sec">Recent errors</div>${s.errors.length ? s.errors.map((e) => `<div class="vera-err"><b>${esc(e.provider || "")}</b> ${esc(e.message)}<small>${new Date(e.at).toLocaleString()}</small></div>`).join("") : `<p class="vera-muted">None.</p>`}
        <div class="vera-sec">Knowledge base</div><p class="vera-muted">${s.kb.entries} entries · built ${esc(s.kb.built)}. Rebuild with <code>node tools/build-kb.mjs</code> and redeploy.</p>`;
      const runTest = (mode) => async () => { const out = $("#admTestOut"); out.textContent = "Testing… this can take up to 20 seconds."; try { const r = await adminCall("/v1/admin/test", { mode }); out.innerHTML = r.results.map((x) => mode === "probe" ? `<div class="vera-err"><b>${esc(x.provider)}</b> ${esc(x.model)} — ${x.ok ? "✓ " + x.ms + " ms" : "✗ " + esc(x.category) + (x.status ? " HTTP " + x.status : "")}</div>` : `<div class="vera-err"><b>${esc(x.label)}</b> ${esc(x.status)}${x.note ? " · " + esc(x.note) : ""}${x.models.map((m) => `<small>${esc(m.model)}: ${m.listed === null ? "not checkable" : m.listed ? "listed" : "NOT listed"}</small>`).join("")}${x.available ? `<small>Available: ${esc(x.available.join(", "))}</small>` : ""}</div>`).join(""); } catch (e) { out.textContent = e.message; } };
      $("#admTest").onclick = runTest("probe"); $("#admModels").onclick = runTest("models");
      $("#admSave").onclick = async () => {
        const limits = {}; $$("[data-lim]", p).forEach((i) => { (limits[i.dataset.lim] ||= {})[i.dataset.k] = Number(i.value); }); limits.upload_mb = Number($("#limMB").value); limits.per_minute = Number($("#limRPM").value);
        const disabled = $$("[data-prov]", p).filter((i) => !i.checked && !i.disabled).map((i) => i.dataset.prov), enabledPaid = $$("[data-prov][data-paid='true']", p).filter((i) => i.checked).map((i) => i.dataset.prov);
        try { await adminCall("/v1/admin/config", { limits, providers: { disabled, enabledPaid, killAll: $("#kAll").checked, killImage: $("#kImg").checked, killResearch: $("#kRes").checked } }); $("#admMsg").textContent = "Saved."; refreshMe(); } catch (e) { $("#admMsg").textContent = e.message; }
      };
    } catch (e) { $(".vera-pbody", p).innerHTML = `<p class="vera-muted center">${esc(e.message)}</p>`; }
  }

  /* ---------------- veraai.html: open as soon as the session is ready ---------------- */
  sessionReady.then(() => open());
})();
