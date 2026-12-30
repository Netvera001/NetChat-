/* NetChat — group events (Gather design). events/{id}; only the chosen group's members can read them. */
import { collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, arrayUnion, onSnapshot, query, where, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

import { googleMap, googleAddress } from "./netchat-map.js?v=2";
import { build, patch, sync } from "./netchat-dom.js";

const CATS = { Social: "#f43f5e,#fbbf24", Tech: "#6366f1,#06b6d4", Workshop: "#10b981,#0891b2", Fitness: "#84cc16,#0d9488", Music: "#c026d3,#4f46e5", Birthday: "#ec4899,#8b5cf6", Wedding: "#e879a0,#f59e0b", Church: "#7c3aed,#2563eb", School: "#0284c7,#14b8a6", Business: "#334155,#0ea5e9", Sports: "#ea580c,#eab308", Food: "#dc2626,#fb923c", Travel: "#0d9488,#3b82f6", Meeting: "#475569,#6366f1", Other: "#64748b,#a855f7" };
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const when = (e) => new Date(`${e.date}T${e.time}`);
const SHARE = { everyone: ["public", "Everyone on my chat list", "All my contacts and all my groups"], contacts: ["person", "Contacts only", "People I chat with one to one"], groups: ["groups", "All my groups", "Every member of every group"], me: ["lock", "Only me", "A private plan"] };
/* Who receives an event, worked out from the chats I am in. */
async function audience(uid, share, only) {
  const members = new Set([uid]), groupIds = [];
  (await getDocs(query(collection(window.netChatDB, "chats"), where("participants", "array-contains", uid)))).forEach((d) => {
    const c = d.data(), group = !!(c.isGroup || c.type === "group");
    if (only ? !only.includes(d.id) : share === "me" || (share === "contacts" && group) || (share === "groups" && !group)) return;
    if (group) groupIds.push(d.id);
    (c.participants || []).forEach((u) => members.add(u));
  });
  return { members: [...members], groupIds };
}
const node = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const people = {};
const person = (uid) => people[uid] || (people[uid] = getDoc(doc(window.netChatDB, "user", uid)).then((s) => s.data() || {}, () => ({})));
const face = (uid) => `<img class="gev-face" data-uid="${esc(uid)}" src="${esc(photos[uid] || "default-avatar.png")}" alt="">`;
function faces(box) { box.querySelectorAll("img[data-uid]").forEach(async (img) => { const p = await person(img.dataset.uid); const src = photos[img.dataset.uid] = p.profileImage || "default-avatar.png"; if (img.getAttribute("src") !== src) img.src = src; const name = img.parentElement.querySelector(`b[data-name="${img.dataset.uid}"]`); if (name) name.textContent = p.userFullname || "NetChat User"; }); }

/* Phone photos are shrunk so they fit inside the event itself. */
async function shrink(file) {
  const img = await createImageBitmap(file), k = Math.min(1, 900 / img.width), c = document.createElement("canvas");
  c.width = img.width * k; c.height = img.height * k; c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  for (const q of [.75, .55, .35]) { const url = c.toDataURL("image/jpeg", q); if (url.length < 300000) return url; }
  throw new Error("too large");
}
/* Same free OpenStreetMap library the app already uses for location sharing. */
let leaflet;
const loadMap = () => window.L?.map ? Promise.resolve(window.L) : leaflet || (leaflet = new Promise((ok, no) => {
  const base = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet", css = document.createElement("link"), js = document.createElement("script");
  css.rel = "stylesheet"; css.href = base + ".css"; js.src = base + ".js"; js.onload = () => ok(window.L); js.onerror = () => { leaflet = null; no(new Error("map")); }; document.head.append(css, js);
}));

let root, cache = null;
const photos = {};
function open(startNew) {
  const uid = window.netChatAuthUser?.uid; if (!uid || root) return;
  const col = collection(window.netChatDB, "events");
  let events = cache || [], loaded = !!cache, filter = "upcoming", current = null, drawn = null, stop;
  const synced = new Set();
  let armed = null;
  let dark = true; try { dark = localStorage.getItem("nc:events:theme") !== "light"; } catch { /* storage blocked */ }
  root = document.createElement("div"); root.className = "ncl gev" + (dark ? " dark" : "");
  root.innerHTML = `<div class="gev-page"><header><button type="button" class="gev-ic ncl-back" aria-label="Back">${icon("arrow_back")}</button><h2>Gather<small class="gev-sub"></small></h2><button type="button" class="gev-ic" data-do="theme" aria-label="Light or dark">${icon("contrast")}</button><button type="button" class="gev-primary" data-do="new">${icon("add")}New</button></header>
    <main><label class="gev-searchbox">${icon("search")}<input class="gev-search" type="search" placeholder="Search events" aria-label="Search events"></label><div class="gev-tabs">${[["upcoming", "Upcoming"], ["week", "This week"], ["mine", "My events"], ["past", "Past"], ["all", "All"]].map(([k, t]) => `<button type="button" data-filter="${k}">${t}</button>`).join("")}</div><p class="gev-error" role="alert"></p><div class="gev-grid"></div></main></div><div class="gev-sheet" hidden></div>`;
  const $ = (s) => root.querySelector(s), sheet = $(".gev-sheet");
  const fail = (e) => { console.warn(e); $(".gev-error").textContent = e.code === "permission-denied" ? "Events are not switched on. Publish the new firestore.rules." : "Could not reach events. Check your connection."; };
  const who = (e, state) => Object.keys(e.rsvps || {}).filter((u) => e.rsvps[u] === state);
  const banner = (e) => e.image?.startsWith("data:image/jpeg;base64,") ? `url(&quot;${esc(e.image)}&quot;)` : `linear-gradient(135deg,${CATS[e.category] || CATS.Other})`;
  const art = (e) => `style="background-image:${banner(e)}"`;
  const month = (e) => when(e).toLocaleString([], { month: "short" });
  const clock = (e) => when(e).toLocaleString([], { hour: "numeric", minute: "2-digit", hour12: true });
  const full = (e) => when(e).toLocaleString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const where_ = (e) => [e.place, e.address].filter(Boolean).join(" · ") || (e.lat != null ? "Pinned location" : "");
  const LABEL = { going: "Going", maybe: "Maybe", no: "Can't go" };
  const MARK = { going: "check_circle", maybe: "help", no: "cancel" };
  const away = (e) => {
    const n = Math.round((new Date(`${e.date}T00:00`) - new Date(`${day()}T00:00`)) / 864e5);
    return n === 0 ? "Today" : n === 1 ? "Tomorrow" : n === -1 ? "Yesterday" : n < 0 ? `${-n} days ago` : n < 14 ? `In ${n} days` : n < 60 ? `In ${Math.round(n / 7)} weeks` : `In ${Math.round(n / 30)} months`;
  };
  const answers = (e) => `<div class="gev-rsvp">${Object.entries(LABEL).map(([k, t]) => `<button type="button" data-rsvp="${k}" data-on="${esc(e.id)}" aria-pressed="${e.rsvps?.[uid] === k}" class="${e.rsvps?.[uid] === k ? k : ""}">${icon(MARK[k])}<span>${t}</span></button>`).join("")}</div>`;
  const crowd = (e) => { const g = who(e, "going"); return `<div class="gev-crowd">${g.slice(0, 4).map(face).join("")}<small>${g.length ? `${g.length} going` : "Be the first to go"}</small></div>`; };
  const hero = (e) => `<article class="gev-hero" data-id="${esc(e.id)}"><div class="gev-art" ${art(e)}><span class="gev-badge">${esc(e.custom || e.category)}</span><span class="gev-badge gev-soon">${away(e)}</span><div class="gev-title"><h3>${esc(e.title)}</h3><p>${esc(full(e))} · ${esc(clock(e))}</p></div></div>
    <div class="gev-body">${where_(e) ? `<p class="gev-line">${icon("location_on")}<span>${esc(where_(e))}</span></p>` : ""}${crowd(e)}${answers(e)}</div></article>`;
  const card = (e) => { const mine = e.rsvps?.[uid], over = e.date < day(); return `<article class="gev-card${over ? " over" : ""}" data-id="${esc(e.id)}"><div class="gev-top"><time ${art(e)}><small>${esc(month(e))}</small><b>${when(e).getDate()}</b></time>
    <div class="gev-what"><h3>${esc(e.title)}</h3><p class="gev-line">${icon("schedule")}<span>${away(e)} · ${esc(clock(e))}</span></p>${where_(e) ? `<p class="gev-line">${icon("location_on")}<span>${esc(where_(e))}</span></p>` : ""}</div></div>
    ${mine || over ? `<div class="gev-foot">${crowd(e)}${mine ? `<span class="gev-pill ${mine}">${icon(MARK[mine])}${LABEL[mine]}</span>` : ""}</div>` : `${crowd(e)}${answers(e)}`}</article>`; };
  function paint() {
    const q = $(".gev-search").value.trim().toLowerCase(), today = day(), week = day(new Date(Date.now() + 7 * 864e5));
    root.querySelectorAll("[data-filter]").forEach((b) => b.classList.toggle("on", b.dataset.filter === filter));
    const ahead = events.filter((e) => e.date >= today).length;
    $(".gev-sub").textContent = !loaded ? "" : ahead ? `${ahead} coming up` : "Nothing coming up";
    const past = (e) => e.date < today;
    const list = events.filter((e) => (filter === "all" || (filter === "mine" ? e.ownerUid === uid : filter === "past" ? past(e) : !past(e) && (filter !== "week" || e.date <= week))) && `${e.title} ${e.place} ${e.custom || e.category}`.toLowerCase().includes(q))
      .sort((a, b) => past(a) !== past(b) ? (past(a) ? 1 : -1) : past(a) ? when(b) - when(a) : when(a) - when(b)); // next first, newest past first
    const items = [];
    let section = "";
    list.forEach((e, i) => {
      if (!i && !past(e) && !q) return items.push({ key: "hero:" + e.id, tpl: node(hero(e)) });
      const name = past(e) ? "Past" : e.date === today ? "Today" : e.date <= week ? "Next 7 days" : "Later";
      if (name !== section) items.push({ key: "head:" + name, tpl: node(`<h4 class="gev-head">${section = name}</h4>`) });
      items.push({ key: e.id, tpl: node(card(e)) });
    });
    if (!list.length) items.push(!loaded ? { key: "wait", tpl: node(`<div class="gev-skeleton"></div>`) } : { key: "none:" + !!events.length, tpl: node(`<div class="gev-none">${icon("celebration")}<b>${events.length ? "Nothing here" : "No events yet"}</b><span>${events.length ? "Try another filter or search." : "Plan a party, a meeting or a hangout and invite your people."}</span><button type="button" class="gev-primary" data-do="new">${icon("add")}Create event</button></div>`) });
    sync($(".gev-grid"), items);
    faces($(".gev-grid"));
  }
  function detail() {
    const e = events.find((x) => x.id === current); if (!e) { if (current) shutSheet(); return; }
    const spot = e.lat != null ? `${e.lat},${e.lng}` : e.place, start = when(e), stamp = (d) => d.toISOString().replace(/[-:]|\.\d{3}/g, ""), owner = e.ownerUid === uid;
    const invited = (e.members?.length || 1) - 1, waiting = (e.members || []).filter((u) => !e.rsvps?.[u]).length;
    const tpl = node(`<div class="gev-box" data-event="${esc(e.id)}"><div class="gev-art" ${art(e)}><button type="button" class="gev-close" data-do="shut" aria-label="Close">${icon("close")}</button><span class="gev-badge">${esc(e.custom || e.category)}</span><span class="gev-badge gev-soon">${away(e)}</span><div class="gev-title"><h3>${esc(e.title)}</h3></div></div><div class="gev-body">
      <div class="gev-row">${icon("calendar_month")}<span><b>${esc(full(e))}</b><small>${esc(clock(e))}</small></span></div>
      ${where_(e) ? `<div class="gev-row">${icon("location_on")}<span><b>${esc(e.place || "Pinned location")}</b>${e.address ? `<small>${esc(e.address)}</small>` : ""}</span></div>` : ""}
      <div class="gev-row">${face(e.ownerUid)}<span><b data-name="${esc(e.ownerUid)}"></b><small>${owner ? `You are hosting · shared with ${invited} ${invited === 1 ? "person" : "people"}` : "Host"}</small></span></div>
      <h4>Will you be there?</h4>${answers(e)}
      <div class="gev-tools">${spot ? `<a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(spot)}" target="_blank" rel="noopener">${icon("directions")}Directions</a>` : ""}<a href="https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(e.title)}&dates=${stamp(start)}/${stamp(new Date(+start + 36e5))}&location=${encodeURIComponent(spot || "")}" target="_blank" rel="noopener">${icon("calendar_add_on")}Add to calendar</a></div>
      ${e.description ? `<h4>About</h4><p class="gev-text">${esc(e.description)}</p>` : ""}
      ${Object.entries(LABEL).map(([k, t]) => who(e, k).length ? `<h4>${t} · ${who(e, k).length}</h4><div class="gev-people">${who(e, k).map((u) => `<div class="gev-person">${face(u)}<b data-name="${esc(u)}"></b></div>`).join("")}</div>` : "").join("")}
      ${waiting ? `<p class="gev-waiting">${waiting} ${waiting === 1 ? "person has" : "people have"} not replied yet</p>` : ""}
      <button type="button" class="danger" data-do="${owner ? "delete" : "remove"}">${icon("delete")}<span>${armed === e.id ? (owner ? "Tap again to delete" : "Tap again to remove") : owner ? "Delete event" : "Remove from my list"}</span></button></div></div>`);
    const box = sheet.firstElementChild;
    sheet.hidden = false;
    // The same event is already open: change only what differs, so it stays where the reader scrolled.
    if (box && drawn?.dataset.event === e.id && box.dataset.event === e.id) patch(drawn, tpl, box); else sheet.replaceChildren(build(tpl));
    drawn = tpl;
    faces(sheet);
  }
  async function form() {
    let image = "", pin = null, map;
    sheet.hidden = false; current = null;
    drawn = null;
    sheet.innerHTML = `<form class="gev-box gev-form"><div class="gev-bar"><button type="button" class="gev-ic" data-do="shut" aria-label="Cancel">${icon("close")}</button><h3>New event</h3></div><div class="gev-scroll">
      <section><h4>${icon("celebration")}What</h4><label>Event title<input name="title" required maxlength="120" placeholder="What are you planning?"></label>
      <fieldset><legend>Category</legend><div class="gev-chips">${Object.keys(CATS).map((c, i) => `<label><input type="radio" name="category" value="${c}" ${i ? "" : "checked"}><span>${c}</span></label>`).join("")}</div></fieldset>
      <label hidden>Your category<input name="custom" maxlength="30"></label></section>
      <section><h4>${icon("schedule")}When</h4><div class="gev-quick">${[["Today", 0], ["Tomorrow", 1], ["Saturday", (6 - new Date().getDay() + 7) % 7 || 7], ["In a week", 7]].map(([t, n]) => `<button type="button" data-day="${day(new Date(Date.now() + n * 864e5))}">${t}</button>`).join("")}</div>
      <div class="gev-two"><label>Date<input name="date" type="date" required value="${day(new Date(Date.now() + 864e5))}"></label><label>Time<input name="time" type="time" required value="18:00"></label></div></section>
      <section><h4>${icon("location_on")}Where</h4><label>Location (optional)<input name="place" maxlength="160" placeholder="Type the place name"></label><button type="button" class="gev-dashed" data-f="map">${icon("add_location_alt")}Choose on map</button>
      <p class="gev-address" hidden></p><div class="gev-pick" hidden><div class="gev-find"><input name="find" type="search" placeholder="Search a street, school, hall..."><button type="button" class="gev-primary" data-f="find">Search</button></div><div class="gev-results" role="status"></div><div class="gev-holder"><div class="gev-map"></div></div><button type="button" class="gev-free" data-f="free" hidden>Map not showing? Use the free map</button><div class="gev-two"><button type="button" class="gev-dashed" data-f="me">My location</button><button type="button" class="gev-primary" data-f="use">Use this spot</button></div></div></section>
      <section><h4>${icon("group")}Who can see it</h4><fieldset aria-label="Share with">${Object.entries(SHARE).map(([k, [ic, t, d]], i) => `<label class="gev-option"><input type="radio" name="share" value="${k}" ${i ? "" : "checked"}>${icon(ic)}<span><b>${t}</b><small>${d}</small></span></label>`).join("")}</fieldset>
      <label class="gev-option gev-later"><input type="checkbox" name="later" checked>${icon("group_add")}<span><b>Include people who join later</b><small>For the groups this is shared with</small></span></label></section>
      <section><h4>${icon("notes")}Details</h4><label class="gev-upload">${icon("add_photo_alternate")}<span>Add a picture (optional)</span><input name="photo" type="file" accept="image/*"></label><img class="gev-preview" alt="" hidden>
      <label>Description<textarea name="description" rows="3" maxlength="2000" placeholder="Anything your guests should know"></textarea></label></section></div>
      <div class="gev-send"><p class="gev-error" role="alert"></p><button type="submit" class="gev-primary">Publish event</button></div></form>`;
    const f = sheet.firstElementChild, el = f.elements, note = f.querySelector(".gev-error"), pick = f.querySelector(".gev-pick"), shown = f.querySelector(".gev-address");
    // Google first; the free map if Google cannot load, is refused, or the person asks for it.
    const showMap = async (free) => {
      const holder = f.querySelector(".gev-holder"), center = map ? [map.getCenter().lat, map.getCenter().lng] : [9.08, 8.68], zoom = map ? map.getZoom() : 6;
      if (map && !free) return setTimeout(() => map.invalidateSize(), 80);
      const box = document.createElement("div"); box.className = "gev-map"; holder.replaceChildren(box); map = null;
      try { if (!free) map = await googleMap(box, center, zoom); } catch (e) { console.warn(e); box.replaceChildren(); }
      if (!map) {
        try { const L = await loadMap(); box.replaceChildren(); map = L.map(box).setView(center, zoom); L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map); }
        catch { note.textContent = "The map could not load. Check your connection."; return; }
      }
      f.querySelector('[data-f="free"]').hidden = !map.google;
      setTimeout(() => { map.invalidateSize(); if (!pin && zoom === 6) locate(); }, 80);
    };
    const refused = () => { if (f.isConnected) { note.textContent = "Google Maps was refused, so the free map is shown."; showMap(true); } };
    window.addEventListener("nc:map-refused", refused, { once: true });
    // Matches and problems are shown right under the search box, where they can be seen.
    const results = f.querySelector(".gev-results");
    f.querySelectorAll("[data-day]").forEach((b) => (b.onclick = () => { el.date.value = b.dataset.day; mark(); }));
    const mark = () => f.querySelectorAll("[data-day]").forEach((b) => b.classList.toggle("on", b.dataset.day === el.date.value));
    el.date.min = day(); mark();
    const search = async () => {
      const q = el.find.value.trim(); results.textContent = "Searching...";
      try {
        let hits = [];
        if (map?.google) { try { hits = await map.search(q); } catch (e) { console.warn(e); } }
        if (!hits.length) hits = await geo("search?limit=5&q=" + encodeURIComponent(q));
        if (!hits.length) { // second service: forgives spelling and finds smaller villages
          const data = await (await fetch("https://photon.komoot.io/api/?limit=5&q=" + encodeURIComponent(q))).json();
          hits = data.features.map((x) => ({ lat: x.geometry.coordinates[1], lon: x.geometry.coordinates[0], display_name: [...new Set([x.properties.name, x.properties.city, x.properties.county, x.properties.state, x.properties.country])].filter(Boolean).join(", ") }));
        }
        results.replaceChildren(...hits.map((hit) => {
          const b = document.createElement("button"); b.type = "button"; b.textContent = hit.display_name;
          b.onclick = () => { map?.setView([+hit.lat, +hit.lon], 16); results.textContent = "Check the pin, then tap Use this spot."; };
          return b;
        }));
        if (hits.length) map?.setView([+hits[0].lat, +hits[0].lon], 16); // jump straight to the best match
        if (!hits.length) results.textContent = `"${q}" is not on the map. Search a nearby town, then drag the map to the exact place.`;
      } catch (e) { console.warn(e); results.textContent = "Search failed. Check your connection and try again."; }
    };
    f.addEventListener("change", () => {
      mark();
      const other = el.category.value === "Other"; el.custom.parentElement.hidden = !other; el.custom.required = other;
      f.querySelector(".gev-later").hidden = !["everyone", "groups"].includes(el.share.value);
    });
    const geo = async (path) => (await fetch("https://nominatim.openstreetmap.org/" + path + "&format=json")).json();
    const locate = () => navigator.geolocation.getCurrentPosition((p) => map?.setView([p.coords.latitude, p.coords.longitude], 17), () => (note.textContent = "Location is off. Search for the place instead."));
    el.photo.onchange = async () => { const img = f.querySelector(".gev-preview"); try { image = el.photo.files[0] ? await shrink(el.photo.files[0]) : ""; } catch { image = ""; note.textContent = "That picture could not be used."; } img.hidden = !image; if (image) img.src = image; };
    f.onclick = async (ev) => {
      const act = ev.target.closest("[data-f]")?.dataset.f; if (!act) return;
      if (act === "map") {
        pick.hidden = false;
        await showMap(false);
      }
      if (act === "free") await showMap(true);
      if (act === "me") locate();
      if (act === "find" && el.find.value.trim()) await search();
      if (act === "use" && map) {
        if (map.getZoom() < 14) { note.textContent = "Zoom in closer so the pin is on the real place."; return; }
        const c = map.getCenter(); pin = { lat: +c.lat.toFixed(6), lng: +c.lng.toFixed(6), address: "" };
        pick.hidden = true; note.textContent = ""; shown.hidden = false; shown.textContent = "Finding the address...";
        const mine = pin;
        try { if (map.google) mine.address = (await googleAddress(c.lat, c.lng)).slice(0, 200); } catch (e) { console.warn(e); }
        if (!mine.address) try { mine.address = String((await geo(`reverse?lat=${c.lat}&lon=${c.lng}`)).display_name || "").slice(0, 200); } catch { /* keep the coordinates */ }
        shown.textContent = mine.address || `${mine.lat}, ${mine.lng}`;
      }
    };
    f.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === el.find) { ev.preventDefault(); f.querySelector('[data-f="find"]').click(); } });
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      if (!el.title.value.trim()) return;
      const button = f.querySelector('[type="submit"]'); button.disabled = true; button.textContent = "Publishing...";
      try {
        const share = el.share.value, to = await audience(uid, share);
        const sent = setDoc(doc(col), { ownerUid: uid, chatId: "", open: false, share, later: el.later.checked && to.groupIds.length > 0, groupIds: to.groupIds, members: to.members, title: el.title.value.trim(), date: el.date.value, time: el.time.value, place: el.place.value.trim(), ...(pin || {}), category: el.category.value, custom: el.category.value === "Other" ? el.custom.value.trim() : "", description: el.description.value.trim(), image, rsvps: { [uid]: "going" }, createdAt: serverTimestamp() });
        const others = to.members.length - 1;
        shutSheet(); toast("Publishing...");
        sent.then(() => toast(others ? `Published and shared with ${others} ${others === 1 ? "person" : "people"}.` : share === "me" ? "Saved. Only you can see it." : "Published, but no one was found to share it with."),
          (e) => { fail(e); toast(e.code === "permission-denied" ? "NOT sent. Publish the latest firestore.rules in Firebase." : "NOT sent. Check your connection."); }); filter = "mine"; paint(); $(".gev-grid").parentElement.scrollTop = 0;
      } catch (e) { console.warn(e); note.textContent = "Could not publish. Check your connection."; button.disabled = false; button.textContent = "Publish event"; }
    };
  }
  const toast = (text) => { $(".gev-toast")?.remove(); const t = document.createElement("div"); t.className = "gev-toast"; t.setAttribute("role", "status"); t.textContent = text; root.append(t); setTimeout(() => t.remove(), 7000); };
  const rsvp = (id, state) => updateDoc(doc(col, id), { [`rsvps.${uid}`]: state }).catch(fail);
  const shutSheet = () => { armed = null; sheet.hidden = true; sheet.innerHTML = ""; current = null; drawn = null; };
  root.addEventListener("click", (ev) => {
    const t = ev.target.closest("[data-do],[data-filter],[data-rsvp],article[data-id]");
    if (ev.target === sheet) return shutSheet();
    if (!t) return;
    const d = t.dataset;
    if (d.filter) { filter = d.filter; paint(); }
    else if (d.rsvp) rsvp(d.on, d.rsvp);
    else if (d.id) { current = d.id; detail(); }
    else if (d.do === "new") form();
    else if (d.do === "shut") shutSheet();
    else if (d.do === "theme") { try { localStorage.setItem("nc:events:theme", root.classList.toggle("dark") ? "dark" : "light"); } catch { /* storage blocked */ } }
    else if (d.do === "remove") {
      if (armed !== current) { armed = current; t.querySelector("span:last-child").textContent = "Tap again to remove"; return; }
      const id = current; shutSheet();
      updateDoc(doc(col, id), { hiddenBy: arrayUnion(uid) }).then(() => toast("Removed from your list."), (e) => { fail(e); toast(e.code === "permission-denied" ? "Not removed. Publish the latest firestore.rules." : "Not removed. Check your connection."); });
    }
    else if (d.do === "delete") { // second tap confirms; no browser pop-up
      if (armed !== current) { armed = current; t.querySelector("span:last-child").textContent = "Tap again to delete"; return; }
      const id = current; armed = null; shutSheet();
      deleteDoc(doc(col, id)).catch((e) => { fail(e); if (e.code === "permission-denied") $(".gev-error").textContent = "Delete was refused. Publish the latest firestore.rules."; });
    }
  });
  $(".gev-search").addEventListener("input", paint);
  $(".ncl-back").onclick = () => { stop?.(); root.remove(); root = null; };
  root.addEventListener("animationend", (ev) => { if (ev.target === root) root.dataset.ready = "1", root.setAttribute("style", ""); });
  document.body.append(root); paint();
  stop = onSnapshot(query(col, where("members", "array-contains", uid)), (snap) => {
    events = cache = snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((e) => !e.hiddenBy?.includes(uid)); loaded = true; paint(); if (current) detail();
    window.netChatEventsSeen?.(events);
    // Organizer: hand "people who join later" events to new group members.
    events.filter((e) => e.ownerUid === uid && (e.later || e.open) && !synced.has(e.id)).forEach(async (e) => {
      synced.add(e.id);
      try {
        const now = await audience(uid, "", e.groupIds || [e.chatId]);
        const add = now.members.filter((u) => !e.members.includes(u));
        if (add.length) await updateDoc(doc(col, e.id), { members: [...e.members, ...add] });
      } catch (err) { console.warn(err); }
    });
  }, fail);
  if (startNew) form();
}
window.netChatOpenEvents = open;

/* "Events" chip beside Work, Unread and Favourites. It appears only when there is an event for you. */
let seenBy = () => {};
window.netChatEventsSeen = (list) => seenBy(list);
(function home() {
  const uid = window.netChatAuthUser?.uid, bar = document.querySelector(".fitter-side");
  if (!uid || !window.netChatDB || !bar) return setTimeout(home, 1500);
  const chip = document.createElement("button"), key = "nc:events:seen:" + uid;
  chip.type = "button"; chip.className = "top-item gev-chip";
  chip.innerHTML = "Events <em hidden></em>";
  let all = [], fresh = [];
  const read = () => { try { return JSON.parse(localStorage.getItem(key)) || []; } catch { return []; } };
  const draw = () => {
    const old = read(), n = fresh.filter((id) => !old.includes(id)).length, em = chip.firstElementChild;
    em.hidden = !n; em.textContent = n || "";
    if (!all.length) return chip.remove();
    const first = [...bar.children].find((b) => b !== chip && /^All\b/.test(b.textContent.trim()));
    if (first) { if (first.nextElementSibling !== chip) first.after(chip); } else if (chip.parentElement !== bar) bar.append(chip);
  };
  const mark = () => { try { localStorage.setItem(key, JSON.stringify(fresh)); } catch { /* storage blocked */ } draw(); };
  const take = (events) => { cache = all = events; events.forEach((e) => Object.keys(e.rsvps || {}).forEach(async (u) => { photos[u] = (await person(u)).profileImage || "default-avatar.png"; })); fresh = events.filter((e) => e.ownerUid !== uid).map((e) => e.id); draw(); };
  seenBy = (events) => { take(events); mark(); };
  chip.addEventListener("click", (ev) => { ev.stopPropagation(); mark(); open(false); });
  new MutationObserver(() => { if (all.length) draw(); }).observe(bar, { childList: true });
  onSnapshot(query(collection(window.netChatDB, "events"), where("members", "array-contains", uid)), (snap) => take(snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((e) => !e.hiddenBy?.includes(uid))), (e) => console.warn(e));
})();
