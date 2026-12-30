/* NetChat — Personal notes (Lumina design). Stored privately in Firestore: user/{uid}/notes. */
import { collection, doc, setDoc, updateDoc, deleteDoc, deleteField, onSnapshot, query, orderBy, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const pref = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch { return null; } };
const OK = /^(P|DIV|BR|B|STRONG|I|EM|U|S|STRIKE|H2|UL|OL|LI|BLOCKQUOTE|SPAN|INPUT|A)$/;

/* Only the editor's own tags survive; scripts, handlers and unknown attributes are removed. */
function clean(html) {
  const t = document.createElement("template"); t.innerHTML = html || "";
  for (const n of [...t.content.querySelectorAll("*")]) {
    if (/^(SCRIPT|STYLE|IFRAME|OBJECT|TEMPLATE|SVG|MATH)$/i.test(n.tagName)) { n.remove(); continue; }
    if (!OK.test(n.tagName) || (n.tagName === "INPUT" && n.getAttribute("type") !== "checkbox")) { n.replaceWith(...n.childNodes); continue; }
    for (const a of [...n.attributes]) {
      const keep = (a.name === "class" && /^checklist-(item|text)( checked)?$/.test(a.value)) || (n.tagName === "INPUT" && /^(type|checked)$/.test(a.name)) || (n.tagName === "A" && a.name === "href" && /^https?:\/\//i.test(a.value));
      if (!keep) n.removeAttribute(a.name);
    }
  }
  return t.innerHTML;
}
function linkify(box) {
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT), nodes = [];
  while (walk.nextNode()) if (!walk.currentNode.parentElement.closest("a") && /(https?:\/\/|www\.)\S/i.test(walk.currentNode.data)) nodes.push(walk.currentNode);
  for (const node of nodes) {
    const out = document.createDocumentFragment();
    node.data.split(/((?:https?:\/\/|www\.)[^\s<>"]+)/gi).forEach((part, i) => {
      if (!(i % 2)) return out.append(part);
      const url = part.replace(/[.,!?;:)\]]+$/, ""), a = document.createElement("a");
      a.href = /^www\./i.test(url) ? "https://" + url : url; a.textContent = url; out.append(a, part.slice(url.length));
    });
    node.replaceWith(out);
  }
}
const plain = (html) => { const t = document.createElement("template"); t.innerHTML = clean(html).replace(/<\/(p|div|li|h2|blockquote)>|<br>/gi, "$&\n"); return t.content.textContent.trim(); };

let root;
function open() {
  const uid = window.netChatAuthUser?.uid; if (!uid || root) return;
  const col = collection(window.netChatDB, "user", uid, "notes");
  let notes = [], active = null, timer, dirty = false, saving = 0, trash = null, stop;
  const tool = (attr, ic, label) => `<button type="button" class="tb" ${attr} title="${label}" aria-label="${label}">${icon(ic)}</button>`;
  root = document.createElement("div"); root.className = "ncl ncn" + (pref("nc:notes:theme") === "dark" ? " dark" : "");
  root.innerHTML = `<div class="ln"><div class="ln-shade" data-do="hide"></div>
  <aside><div class="ln-brand"><i>${icon("ink_pen")}</i><b>Lumina Notes</b><button type="button" class="ln-plus" data-do="new" aria-label="New note">${icon("add")}</button><button type="button" class="tb" data-do="hide" aria-label="Close menu">${icon("close")}</button></div>
    <label class="ln-search">${icon("search")}<input type="search" placeholder="Search notes..."></label><div class="ln-list"></div>
    <div class="ln-foot"><button type="button" data-do="theme"></button></div></aside>
  <main><header><button type="button" class="tb ncl-back" aria-label="Back to NetChat">${icon("arrow_back")}</button><button type="button" class="tb" data-do="show" aria-label="Open notes list">${icon("menu")}</button>
    <span class="ln-status" role="status"></span><button type="button" class="ln-delete" data-do="delete">${icon("delete")}Delete</button></header>
    <div class="ln-empty"><button type="button" data-do="new"><i>${icon("add")}</i><b>New Note</b><span>Tap the + button to start writing</span></button></div>
    <div class="ln-editor"><div class="ln-tools">${[["bold", "format_bold", "Bold"], ["italic", "format_italic", "Italic"], ["underline", "format_underlined", "Underline"], ["strikeThrough", "format_strikethrough", "Strikethrough"], ["h2", "format_h2", "Heading"], ["insertUnorderedList", "format_list_bulleted", "Bullet list"], ["insertOrderedList", "format_list_numbered", "Numbered list"], ["check", "check_box", "Checklist"], ["blockquote", "format_quote", "Quote"], ["removeFormat", "format_clear", "Clear formatting"]].map(([c, i, l]) => tool(`data-cmd="${c}"`, i, l)).join("")}<button type="button" class="ln-dots" data-do="dots">● Auto-dots</button></div>
      <div class="ln-write"><input class="ln-title" placeholder="Note title..." maxlength="200"><div class="ln-body" contenteditable="true"></div></div>
      <footer><span></span><span></span></footer></div></main></div>`;
  const $ = (s) => root.querySelector(s), title = $(".ln-title"), body = $(".ln-body"), search = $(".ln-search input"), status = $(".ln-status");
  let dots = pref("nc:notes:dots") !== "false";

  const say = (text, bad) => { status.textContent = text; status.classList.toggle("bad", !!bad); };
  const fail = (e) => { console.warn(e); say(e.code === "permission-denied" ? "Publish the new firestore.rules" : "Not saved. Check connection", true); };
  const track = (p) => { saving++; say("Saving..."); p.then(() => { if (!--saving) say("● Saved"); }, (e) => { saving--; fail(e); }); };
  const stats = () => { const words = body.innerText.trim().split(/\s+/).filter(Boolean).length, f = root.querySelectorAll("footer span"); f[0].textContent = `${words} ${words === 1 ? "word" : "words"}`; f[1].textContent = `${words ? Math.max(1, Math.ceil(words / 200)) : 0} min read`; };
  function paint() {
    const q = search.value.trim().toLowerCase();
    $(".ln-list").innerHTML = notes.filter((n) => n.id !== trash?.note.id && (!q || (n.title + " " + plain(n.body)).toLowerCase().includes(q)))
      .map((n) => `<button type="button" data-id="${esc(n.id)}" class="${n.id === active?.id ? "on" : ""}"><b>${esc(n.title.trim() || "Untitled Note")}</b><span>${esc(plain(n.body).split("\n")[0])}</span></button>`).join("");
    root.classList.toggle("editing", !!active);
    $("[data-do=theme]").innerHTML = root.classList.contains("dark") ? icon("light_mode") + "Light Mode" : icon("dark_mode") + "Dark Mode";
    $(".ln-dots").classList.toggle("on", dots); body.classList.toggle("auto-dots", dots);
    body.dataset.placeholder = dots ? "Start writing... each paragraph gets a dot" : "Start writing your note...";
  }
  function fill() { title.value = active?.title || ""; body.innerHTML = clean(active?.body); linkify(body); stats(); }
  function flush() {
    clearTimeout(timer); if (!dirty || !active) return; dirty = false;
    const html = clean(body.innerHTML);
    if (html.length > 200000) return say("Note is too long to save", true);
    Object.assign(active, { title: title.value, body: html });
    track(updateDoc(doc(col, active.id), { title: title.value, body: html, updatedAt: serverTimestamp(), text: deleteField() }));
  }
  const edited = () => { if (!active) return; dirty = true; say("Saving..."); stats(); clearTimeout(timer); timer = setTimeout(() => { flush(); paint(); }, 700); };
  function leave() { // save the open note; drop it if it was never written in
    flush();
    if (active && !active.title.trim() && !plain(active.body)) { deleteDoc(doc(col, active.id)).catch(fail); notes = notes.filter((n) => n !== active); }
    active = null;
  }
  function select(note) { if (note !== active) { leave(); active = note; fill(); say(""); } root.classList.remove("menu"); paint(); }
  function create() {
    leave(); const ref = doc(col);
    active = { id: ref.id, title: "", body: "", at: Date.now() }; notes.unshift(active);
    track(setDoc(ref, { title: "", body: "", createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
    fill(); root.classList.remove("menu"); paint(); title.focus();
  }
  function commit() { if (!trash) return; const { note, bar, t } = trash; trash = null; clearTimeout(t); bar.remove(); deleteDoc(doc(col, note.id)).catch(fail); notes = notes.filter((n) => n.id !== note.id); }
  function remove() {
    if (!active) return; flush(); commit();
    const note = active, bar = document.createElement("div"); bar.className = "ln-undo"; bar.innerHTML = `Note deleted<button type="button">Undo</button>`;
    bar.lastChild.onclick = () => { clearTimeout(trash.t); trash = null; bar.remove(); select(note); };
    $(".ln").append(bar); trash = { note, bar, t: setTimeout(commit, 5000) };
    active = null; paint();
  }
  const acts = {
    new: create, delete: remove, show: () => root.classList.add("menu"), hide: () => root.classList.remove("menu"),
    theme: () => { pref("nc:notes:theme", root.classList.toggle("dark") ? "dark" : "light"); paint(); },
    dots: () => { dots = !dots; pref("nc:notes:dots", dots); paint(); }
  };
  function format(cmd) {
    body.focus();
    if (cmd === "h2" || cmd === "blockquote") document.execCommand("formatBlock", false, document.queryCommandValue("formatBlock").toLowerCase() === cmd ? "p" : cmd);
    else if (cmd === "check") document.execCommand("insertHTML", false, `<div class="checklist-item"><input type="checkbox"><span class="checklist-text">To-do item</span></div><p><br></p>`);
    else document.execCommand(cmd, false, null);
    edited();
  }
  root.addEventListener("mousedown", (e) => { if (e.target.closest("[data-cmd]")) e.preventDefault(); });
  root.addEventListener("click", (e) => {
    const a = e.target.closest(".ln-body a"); if (a) { e.preventDefault(); return window.open(a.href, "_blank", "noopener"); }
    const b = e.target.closest("button, [data-do]"); if (!b) return;
    if (b.dataset.cmd) format(b.dataset.cmd); else if (b.dataset.id) select(notes.find((n) => n.id === b.dataset.id)); else acts[b.dataset.do]?.();
  });
  search.addEventListener("input", paint);
  title.addEventListener("input", edited);
  title.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); body.focus(); if (!body.innerHTML.trim()) document.execCommand("formatBlock", false, "p"); } });
  body.addEventListener("input", () => { if (body.firstChild?.nodeType === 3) document.execCommand("formatBlock", false, "p"); edited(); });
  body.addEventListener("change", (e) => { const item = e.target.closest(".checklist-item"); if (!item) return; item.classList.toggle("checked", e.target.checked); e.target.toggleAttribute("checked", e.target.checked); edited(); });
  body.addEventListener("paste", (e) => { e.preventDefault(); document.execCommand("insertText", false, e.clipboardData.getData("text/plain")); });
  body.addEventListener("blur", () => { linkify(body); });
  const hidden = () => { if (document.hidden) flush(); };
  document.addEventListener("visibilitychange", hidden);
  const shut = () => { commit(); leave(); stop?.(); document.removeEventListener("visibilitychange", hidden); root.remove(); root = null; };
  $(".ncl-back").onclick = shut;
  document.body.append(root); document.execCommand("defaultParagraphSeparator", false, "p"); paint();

  let first = true;
  stop = onSnapshot(query(col, orderBy("createdAt")), (snap) => {
    notes = snap.docs.map((d) => {
      const n = d.data({ serverTimestamps: "estimate" });
      return { id: d.id, title: n.title || "", body: n.body || (n.text ? `<p>${esc(n.text).replace(/\n/g, "<br>")}</p>` : ""), at: (n.updatedAt || n.createdAt)?.toMillis?.() || 0 };
    }).sort((a, b) => b.at - a.at);
    const mine = active && notes.find((n) => n.id === active.id);
    if (mine) { const typing = dirty || root.contains(document.activeElement) && document.activeElement.closest(".ln-write"); const changed = mine.body !== active.body || mine.title !== active.title; active = mine; if (changed && !typing) fill(); }
    else if (first && !active && notes.length) { active = notes[0]; fill(); }
    first = false; paint();
  }, fail);
}
window.netChatOpenNotes = open;




