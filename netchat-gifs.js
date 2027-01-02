(() => {
  let remote = {};   // set by the admin dashboard
  const keys = () => ({ giphy: remote.giphy || window.NC_GIF_KEYS?.giphy, klipy: remote.klipy || window.NC_GIF_KEYS?.klipy });
  const firestore = () => import("https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js");
  async function loadRemote() {
    try { const f = await firestore(); remote = (await f.getDoc(f.doc(window.netChatDB, "appConfig", "gif"))).data() || {}; } catch {}
  }
  const reported = {};
  async function report(name, error) {
    if (!navigator.onLine || Date.now() - (reported[name] || 0) < 600000) return;
    reported[name] = Date.now();
    try { const f = await firestore(); await f.setDoc(f.doc(window.netChatDB, "appConfig", "gifHealth"), { [name + "At"]: f.serverTimestamp(), [name + "Error"]: String(error?.message || error).slice(0, 60) }, { merge: true }); } catch {}
  }
  const NAMES = { giphy: "GIPHY", klipy: "KLIPY" };
  const userId = () => {
    let id = localStorage.getItem("nc.gifUser");
    if (!id) { id = crypto.randomUUID?.() || String(Math.random()).slice(2); localStorage.setItem("nc.gifUser", id); }
    return id;
  };
  async function getJson(url) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 8000);
    try { const r = await fetch(url, { signal: stop.signal }); if (!r.ok) throw new Error(r.status); return await r.json(); }
    finally { clearTimeout(timer); }
  }
  const providers = {
    async giphy(q, kind, page) {
      const p = new URLSearchParams({ api_key: keys().giphy, limit: "24", rating: "g", offset: String(page * 24) });
      if (q) p.set("q", q);
      const j = await getJson(`https://api.giphy.com/v1/${kind}/${q ? "search" : "trending"}?${p}`);
      return j.data.map((g) => ({ source: "giphy", title: g.title, thumb: g.images.fixed_width_small?.url || g.images.fixed_width.url,
        url: g.images.downsized?.url || g.images.original.url, sent: g.analytics?.onsent?.url }));
    },
    async klipy(q, kind, page) {
      const p = new URLSearchParams({ per_page: "24", page: String(page + 1), customer_id: userId(), content_filter: "high" });
      if (q) p.set("q", q);
      const j = await getJson(`https://api.klipy.com/api/v1/${encodeURIComponent(keys().klipy)}/${kind}/${q ? "search" : "trending"}?${p}`);
      if (!Array.isArray(j.data?.data)) throw new Error("Unexpected KLIPY reply");
      return j.data.data.map((g) => {
        const f = g.file || g.files || {}, pick = (...s) => s.map((k) => f[k]?.gif?.url || f[k]?.webp?.url || f[k]?.png?.url).find(Boolean);
        return { source: "klipy", title: g.title, thumb: pick("xs", "sm", "md"), url: pick("md", "sm", "hd") };
      }).filter((g) => g.url);
    }
  };
  async function load(mode, q, kind = "gifs", page = 0) {
    if (window.netChatDB) await loadRemote();   // keys saved on the admin page
    const ready = Object.keys(providers).filter((n) => keys()[n]);
    if (!ready.length) throw new Error("Add your API keys in gif-config.js");
    let use = mode === "both" ? ready : ready.filter((n) => n === mode);
    if (!use.length) use = ready;
    let done = await Promise.allSettled(use.map((n) => providers[n](q, kind, page)));
    const others = ready.filter((n) => !use.includes(n));
    if (done.every((d) => d.status === "rejected") && others.length) { use = others; done = await Promise.allSettled(use.map((n) => providers[n](q, kind, page))); }
    done.forEach((d, i) => { if (d.status === "rejected") report(use[i], d.reason); });
    const lists = done.filter((d) => d.status === "fulfilled").map((d) => d.value);
    if (!lists.length) throw new Error("GIF search is unavailable. Check your connection and keys.");
    const items = [];
    for (let i = 0; i < Math.max(...lists.map((l) => l.length)); i++) lists.forEach((l) => l[i] && items.push(l[i]));
    return { items, failed: use.filter((_, i) => done[i].status === "rejected") };
  }
  // Loads the next page whenever the end of a list scrolls into view.
  function endless(container, alive, fetchPage, draw) {
    const end = document.createElement("div"), seen = new Set(); end.style.height = "40px";
    let page = 1, busy = false;
    const watch = new IntersectionObserver(async ([entry]) => {
      if (!alive()) return watch.disconnect();
      if (!entry.isIntersecting || busy) return;
      busy = true;
      try {
        const fresh = (await fetchPage(page++)).items.filter((i) => !seen.has(i.url) && seen.add(i.url));
        if (!alive() || !fresh.length || page > 20) watch.disconnect();
        if (alive() && fresh.length) { container.insertBefore(draw(fresh), end); watch.unobserve(end); watch.observe(end); }
      } catch { page--; }
      busy = false;
    }, { rootMargin: "0px 0px 300px 0px" });
    container.appendChild(end); watch.observe(end);
  }
  function mount(host, addToComposer, sheet) {
    if (!document.getElementById("ncgStyle")) {
      const css = document.createElement("style"); css.id = "ncgStyle";
      css.textContent = `.clippardy-media-view:has(.ncg){padding:0}
.ncg{text-align:left;width:100%}
.ncg-top,.ncg-chips{display:none}
.ncg-mid .ncg-chips{display:flex;gap:10px;overflow-x:auto;padding:10px 16px;position:sticky;top:0;z-index:2;background:#11181d;touch-action:pan-x}
.ncg-chips button{flex:none;padding:8px 16px;border-radius:22px;border:1px solid #36434a;background:none;color:#cbd5da;font-size:15px}
.ncg-full:has(.ncg) .clippardy-keyboard-toolbar{display:none}
.ncg-full .ncg-top{touch-action:none;display:block;position:sticky;top:0;z-index:2;background:#11181d;padding:6px 16px 10px}
.ncg-search{display:flex;align-items:center;gap:12px;height:52px;padding:0 16px;border-radius:28px;background:#000}
.ncg-back{border:0;background:none;color:#e8eef0;font-size:24px;padding:0}
.ncg-search input{flex:1;min-width:0;border:0;outline:0;background:none;color:#f1f5f9;font-size:17px}
.ncg-row{display:flex;gap:8px;margin-top:10px;align-items:center}
.ncg-seg{flex:1;display:grid;grid-template-columns:1fr 1fr;border:1px solid #36434a;border-radius:20px;overflow:hidden}
.ncg-seg button{height:36px;border:0;background:none;color:#cbd5da;font-weight:700}
.ncg-seg button:first-child{background:#29343a}
.ncg select{height:38px;border:0;border-radius:19px;padding:0 8px;background:#1d2733;color:#e2e8f0;font-size:13px}
.ncg-add{flex:none;width:38px;height:38px;display:grid;place-items:center;border-radius:50%;background:#22d3ee;color:#06202a;font-size:22px}
.ncg-note{margin:0 12px 6px;font-size:12px;color:#94a3b8}.ncg-note:empty{display:none}
.ncg-grid{columns:3;column-gap:4px;padding:0 4px}
.ncg-grid button,.ncg-grid i{display:block;width:100%;margin:0 0 4px;padding:0;border:0;position:relative;background:#3f484f;break-inside:avoid}
.ncg-grid i{height:96px}
.ncg-grid button:disabled{opacity:.45}.ncg-grid img{display:block;width:100%;min-height:56px}
.ncg-grid small{position:absolute;right:3px;bottom:3px;padding:0 4px;border-radius:5px;background:#0008;color:#fff;font-size:7px}
.ncg-credit{margin:8px 0;text-align:center;font-size:10px;color:#64748b}`;
      document.head.appendChild(css);
    }
    const box = document.createElement("div");
    box.className = "ncg";
    box.innerHTML = `<div class="ncg-top"><div class="ncg-search"><button type="button" class="ncg-back" aria-label="Back">←</button><input type="search" aria-label="Search GIFs" placeholder="Search KLIPY &amp; GIPHY"></div>
      <div class="ncg-row"><div class="ncg-seg"><button type="button">GIF</button><button type="button" data-stickers>Stickers</button></div>
      </div></div>
      <div class="ncg-chips">${["👋 Hi","😂 Haha","❤️ Love","😢 Sad","😮 Wow","🎉 Happy Birthday","🙏 Thank you","🌅 Good Morning"].map((c) => `<button type="button">${c}</button>`).join("")}</div>
      <p data-note class="ncg-note"></p><div data-grid class="ncg-grid"></div><div data-more></div><p class="ncg-credit">Powered by KLIPY · Powered By GIPHY</p>`;
    host.appendChild(box);
    const input = box.querySelector('input[type="search"]'), note = box.querySelector("[data-note]"), grid = box.querySelector("[data-grid]");
    let run = 0, timer;
    async function search() {
      const mine = ++run; note.textContent = ""; grid.innerHTML = "<i></i>".repeat(12);
      try {
        await loadRemote();
        const { items, failed } = await load(remote.mode || "both", input.value.trim());
        if (mine !== run) return;
        note.textContent = items.length ? "" : "No GIFs found.";
        const tile = (g) => {
          const b = document.createElement("button"), img = new Image();
          b.type = "button";
          img.src = g.thumb || g.url; img.alt = g.title || "GIF"; img.loading = "lazy";
          const tag = document.createElement("small"); tag.textContent = NAMES[g.source];
          b.append(img, tag);
          b.onclick = () => {
            addToComposer(g.url);
            if (g.sent) fetch(`${g.sent}&random_id=${userId()}&ts=${Date.now()}`).catch(() => {});
          };
          return b;
        };
        grid.replaceChildren(...items.map(tile));
        box.querySelector("[data-more]").replaceChildren();
        const term = input.value.trim();
        if (items.length) endless(box.querySelector("[data-more]"), () => mine === run && box.isConnected,
          (page) => load(remote.mode || "both", term, "gifs", page),
          (fresh) => { const extra = document.createElement("div"); extra.className = "ncg-grid"; extra.append(...fresh.map(tile)); return extra; });
      } catch (e) { if (mine === run) { grid.replaceChildren(); note.textContent = e.message; } }
    }
    input.oninput = () => { clearTimeout(timer); timer = setTimeout(search, 450); };
    search();
    input.onfocus = () => sheet?.setSheet("full");
    box.querySelector(".ncg-back").onclick = () => { input.value = ""; input.blur(); sheet?.setSheet("mid"); search(); };
    box.querySelector("[data-stickers]").onclick = () => sheet?.stickers();
    box.querySelectorAll(".ncg-chips button").forEach((chip) => { chip.onclick = () => {
      input.value = chip.textContent.slice(chip.textContent.indexOf(" ") + 1); sheet?.setSheet("full"); search();
    }; });
  }
  // A message that is only a GIPHY/KLIPY link is drawn as the GIF itself (private, group and channel).
  const GIF_LINK = /^(https:\/\/(media\d*\.giphy\.com|[\w.-]*klipy\.com)\/\S+\.(gif|webp|png)(\?[^\s#]*)?(#nc-sticker)?|https:\/\/res\.cloudinary\.com\/\S+#nc-sticker)$/i;
  function decorate() {
    document.querySelectorAll(".msg-bubble > p.msg-text:not([data-gif])").forEach((p) => {
      const url = p.textContent.trim(); if (!GIF_LINK.test(url)) return;
      p.dataset.gif = "1"; p.style.display = "none";
      const img = new Image(); img.src = url; img.alt = "GIF"; img.className = "ncg-msg";
      p.before(img); p.parentElement.classList.add("ncg-bubble");
      if (url.endsWith("#nc-sticker")) { img.alt = "Sticker"; p.parentElement.classList.add("nc-sticker"); }
    });
  }
  if (typeof document !== "undefined") {
    const css = document.createElement("style");
    css.textContent = `html body .msg-row .msg-bubble.ncg-bubble.ncg-bubble{display:block!important;position:relative;width:fit-content!important;max-width:72vw!important;padding:3px!important;border-radius:14px!important}
html body .msg-row .msg-bubble .ncg-msg{display:block;width:auto!important;height:auto!important;min-width:110px;max-width:190px!important;max-height:210px!important;object-fit:cover;border-radius:11px}
html body .msg-row .msg-bubble.ncg-bubble>.msg-meta{position:absolute;right:8px;bottom:8px;margin:0!important;padding:3px 6px!important;border-radius:10px;background:#0009;color:#fff}
html body .msg-row .msg-bubble.ncg-bubble>.msg-meta *{color:#fff!important}`;
    css.textContent += `html body .msg-row .msg-bubble.ncg-bubble.nc-sticker{background:transparent!important;border:0!important;box-shadow:none!important}
html body .msg-row .msg-bubble.nc-sticker .ncg-msg{width:150px!important;height:150px!important;max-width:150px!important;object-fit:contain}
.msg-bubble.nc-sticker::before,.msg-bubble.nc-sticker::after{display:none!important}`;
    document.head.appendChild(css);
    new MutationObserver(decorate).observe(document.documentElement, { childList: true, subtree: true });
  }
  window.NCGifs = { mount, load, endless, isGif: (text) => GIF_LINK.test(text), label: (text) => (GIF_LINK.test(text) ? (text.endsWith("#nc-sticker") ? "Sticker" : "GIF") : "") };
})();
