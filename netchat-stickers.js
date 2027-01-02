(() => {
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || "[]"); } catch { return []; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { alert("Phone storage for stickers is full. Delete some in Manage."); } };
  const LIB = "clippardy.personalStickers.v1", FAV = "nc.stickerFav", REC = "nc.stickerRecent";
  const css = document.createElement("style");
  css.textContent = `.ncs{width:100%;text-align:left}.ncs-bar{display:flex;gap:10px;overflow-x:auto;padding:10px 12px}
.ncs-bar button{flex:none;padding:8px 15px;border-radius:22px;border:1px solid #36434a;background:none;color:#cbd5da;font-size:14px}
.ncs-bar button.on{background:#22d3ee;color:#06202a}
.ncs input[type=search]{display:block;width:calc(100% - 24px);margin:0 12px 8px;padding:11px 16px;border:0;border-radius:22px;background:#000;color:#fff}.ncs input[type=search][hidden]{display:none}
.ncs h4{margin:12px 12px 6px;font-size:13px;color:#94a3b8}.ncs-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;padding:0 10px}
.ncs-grid>*{aspect-ratio:1;border:0;padding:0;background:none;position:relative;-webkit-user-select:none;user-select:none}
.ncs-grid img{width:100%;height:100%;object-fit:contain;pointer-events:none;border-radius:8px}
.ncs-grid label{display:grid;place-content:center;text-align:center;border-radius:12px;background:#1d2733;color:#e2e8f0;font-size:12px}
.ncs-grid label b{font-size:26px;color:#22d3ee}.ncs-del{position:absolute;top:0;right:0;background:#dc2626;color:#fff;border-radius:50%;width:20px;height:20px;line-height:20px;text-align:center}
.ncs-note{margin:8px 12px;font-size:12px;color:#94a3b8}.ncs-credit{text-align:center;font-size:10px;color:#64748b}`;
  document.head.appendChild(css);
  function mount(host, api) {
    host.innerHTML = `<div class="ncs"><input type="search" placeholder="Search KLIPY &amp; GIPHY" hidden><div class="ncs-bar"></div><div></div></div>`;
    const [search, bar, body] = host.firstChild.children;
    let manage = false, run = 0, timer, press, held = false;
    function tile(item) {
      const b = document.createElement("button"); b.type = "button";
      const img = new Image(); img.src = item.thumb || item.data || item.url; img.alt = item.name || "Sticker"; img.loading = "lazy"; b.appendChild(img);
      if (manage && item.data) { const x = document.createElement("span"); x.className = "ncs-del"; x.textContent = "×"; b.appendChild(x); }
      const same = (x) => x.id === item.id;
      b.onpointerdown = () => { held = false; press = setTimeout(() => {
        held = true; const favs = read(FAV), had = favs.some(same);
        write(FAV, had ? favs.filter((x) => !same(x)) : [item, ...favs].slice(0, 40));
        api.notice(had ? "Removed from Favourites" : "Added to Favourites"); home();
      }, 500); };
      b.onpointerup = b.onpointercancel = b.onpointerleave = () => clearTimeout(press);
      b.oncontextmenu = (e) => e.preventDefault();
      b.onclick = async () => {
        if (held) return;
        if (manage && item.data) { [LIB, FAV, REC].forEach((k) => write(k, read(k).filter((x) => !same(x)))); return home(); }
        write(REC, [item, ...read(REC).filter((x) => !same(x))].slice(0, 12));
        b.disabled = true; await api.send(item); b.disabled = false;
      };
      return b;
    }
    function section(title, items, first) {
      const wrap = document.createElement("div"), grid = document.createElement("div");
      wrap.innerHTML = `<h4>${title}</h4>`; grid.className = "ncs-grid";
      if (first) grid.appendChild(first);
      items.forEach((i) => grid.appendChild(tile(i))); wrap.appendChild(grid); return wrap;
    }
    function home() {
      run++;
      const add = document.createElement("label"); add.innerHTML = `<span><b>＋</b><br>Create sticker</span><input type="file" accept="image/*" hidden>`;
      add.querySelector("input").onchange = (e) => { if (e.target.files[0]) api.create(e.target.files[0]); };
      const mine = read(LIB), fav = read(FAV), feed = document.createElement("div");
      body.replaceChildren(section("My stickers", mine, add), ...(fav.length ? [section("Favourites", fav)] : []), feed);
      online("", feed);
    }
    async function online(term, box = body) {
      const mine = term ? ++run : run; box.innerHTML = `<p class="ncs-note">Loading online stickers…</p>`;
      try {
        const { items } = await window.NCGifs.load("both", term, "stickers");
        if (mine !== run) return;
        box.replaceChildren(section(items.length ? "Online stickers" : "No stickers found", items.map((s) => ({ id: s.url, url: s.url, thumb: s.thumb }))));
        box.insertAdjacentHTML("beforeend", `<p class="ncs-credit">Powered by KLIPY · Powered By GIPHY</p>`);
        const asItem = (s) => ({ id: s.url, url: s.url, thumb: s.thumb });
        if (items.length) window.NCGifs.endless(box, () => mine === run && box.isConnected,
          (page) => window.NCGifs.load("both", term, "stickers", page),
          (fresh) => { const grid = document.createElement("div"); grid.className = "ncs-grid"; grid.style.marginTop = "10px"; grid.append(...fresh.map((s) => tile(asItem(s)))); return grid; });
      } catch (e) { if (mine === run) box.innerHTML = `<p class="ncs-note">${e.message}</p>`; }
    }
    ["⭐ Mine", "👋 Hi", "😂 Haha", "❤️ Love", "😢 Sad", "😮 Wow", "🙏 Thanks", "🎉 Birthday", "Manage"].forEach((label) => {
      const b = document.createElement("button"); b.type = "button"; b.textContent = label;
      b.onclick = () => {
        if (label === "Manage") { manage = !manage; b.classList.toggle("on", manage); return home(); }
        manage = false; bar.querySelectorAll(".on").forEach((x) => x.classList.remove("on"));
        if (label === "⭐ Mine") return home();
        b.classList.add("on"); online(label.slice(label.indexOf(" ") + 1));
      };
      bar.appendChild(b);
    });
    search.oninput = () => { clearTimeout(timer); timer = setTimeout(() => (search.value.trim() ? online(search.value.trim()) : home()), 450); };
    home();
  }
  window.NCStickers = { mount, toggleSearch(panel) { const i = panel.querySelector(".ncs input[type=search]"); if (!i) return; i.hidden = !i.hidden; if (!i.hidden) i.focus(); } };
})();
