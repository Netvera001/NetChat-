(() => {
  const URL_ = "https://cdn.jsdelivr.net/npm/emoji-picker-element-data@1/en/emojibase/data.json";
  const CATS = [["recent","🕘","Recents",[]],["smileys","😀","Smileys & People",[0,1]],["animals","🐻","Animals & Nature",[3]],["food","🍔","Food & Drink",[4]],
    ["activity","⚽","Activities",[6]],["travel","🚗","Travel & Places",[5]],["objects","💡","Objects",[7]],["symbols","❤️","Symbols",[8]],["flags","🏳️","Flags",[9]]];
  let data;
  const recents = () => { try { return JSON.parse(localStorage.getItem("nc.recentEmoji") || "[]"); } catch { return []; } };
  async function load() {
    if (data) return data;
    const store = window.caches ? await caches.open("nc-emoji") : null;
    let res = await store?.match(URL_);
    if (!res) { res = await fetch(URL_); if (!res.ok) throw new Error(res.status); await store?.put(URL_, res.clone()); }
    const list = await res.json();
    // Hide emoji this phone cannot draw: a supported one paints in colour.
    const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const draws = (e) => { c.canvas.width = c.canvas.height = 20; c.font = "16px sans-serif"; c.textBaseline = "top"; c.fillStyle = "#000"; c.fillText(e, 0, 0);
      const p = c.getImageData(0, 0, 20, 20).data; for (let i = 0; i < p.length; i += 4) if (p[i + 3] && (p[i] || p[i + 1] || p[i + 2])) return true; return false; };
    const ok = {};
    list.forEach((x) => { if (x.group !== 9 && !(x.version in ok)) ok[x.version] = draws(x.emoji); });
    data = list.filter((x) => ok[x.version] !== false).sort((a, b) => a.order - b.order);
    return data;
  }
  const style = document.createElement("style");
  style.textContent = `.nce{display:flex;flex-direction:column;height:100%;width:100%;position:relative}
.nce input{margin:8px 12px;padding:10px 14px;border:0;border-radius:20px;background:#1d2733;color:#fff;font-size:15px}.nce input[hidden]{display:none}
.nce-scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;touch-action:pan-y}
.nce h4{margin:10px 12px 4px;font-size:13px;color:#aebac1}
.nce section{content-visibility:auto;contain-intrinsic-size:auto 400px}
.nce-grid{display:grid;grid-template-columns:repeat(8,1fr)}
.nce-grid button{border:0;background:none;padding:0;height:44px;font-size:27px;line-height:44px;-webkit-user-select:none;user-select:none}
.nce-nav{display:flex;border-top:1px solid #2b363c;background:#11181d}
.nce-nav button{flex:1;height:44px;border:0;background:none;font-size:18px;filter:grayscale(1);opacity:.6}
.nce-nav button.on{filter:none;opacity:1;background:#29343a;border-radius:22px}
.nce-skins{position:absolute;left:8px;right:8px;bottom:52px;display:flex;justify-content:space-around;background:#233138;border-radius:16px;z-index:3}
.nce-skins button{border:0;background:none;font-size:30px;padding:8px 4px}`;
  document.head.appendChild(style);
  async function mount(host, pick) {
    host.innerHTML = `<div class="nce"><input type="search" placeholder="Search emoji" hidden><div class="nce-scroll">Loading emojis…</div><div class="nce-nav"></div></div>`;
    const root = host.firstChild, [search, scroll, nav] = root.children;
    let all;
    try { all = await load(); } catch {
      scroll.innerHTML = `<h4>Couldn't load emojis. Check your connection.</h4><div class="nce-grid"><button type="button">🔄</button></div>`;
      scroll.querySelector("button").onclick = () => mount(host, pick); return;
    }
    let held, timer;
    const choose = (e) => { localStorage.setItem("nc.recentEmoji", JSON.stringify([e, ...recents().filter((x) => x !== e)].slice(0, 32))); pick(e); };
    const closeSkins = () => root.querySelector(".nce-skins")?.remove();
    function section(title, emojis, id) {
      const s = document.createElement("section"); s.dataset.cat = id;
      s.innerHTML = `<h4>${title}</h4><div class="nce-grid">${emojis.map((e) => `<button type="button">${e}</button>`).join("")}</div>`;
      return s;
    }
    function draw(term) {
      closeSkins();
      if (term) {
        const hits = all.filter((x) => `${x.annotation} ${(x.tags || []).join(" ")}`.toLowerCase().includes(term)).map((x) => x.emoji);
        scroll.replaceChildren(section(hits.length ? "Results" : "No emoji found", hits, "search")); return;
      }
      scroll.replaceChildren(...CATS.map(([id, , title, groups]) => section(title, id === "recent" ? recents() : all.filter((x) => groups.includes(x.group)).map((x) => x.emoji), id))
        .filter((s) => s.querySelector("button")));
      scroll.onscroll();
    }
    nav.replaceChildren(...CATS.map(([id, icon, title]) => {
      const b = document.createElement("button"); b.type = "button"; b.textContent = icon; b.dataset.cat = id; b.setAttribute("aria-label", title);
      b.onclick = () => { if (search.value) { search.value = ""; draw(""); } const s = scroll.querySelector(`[data-cat="${id}"]`); if (s) s.scrollIntoView({ block: "start" }); };
      return b;
    }));
    scroll.onscroll = () => {
      const top = scroll.getBoundingClientRect().top + 30;
      let now; scroll.querySelectorAll("section").forEach((s) => { if (!now || s.getBoundingClientRect().top <= top) now = s.dataset.cat; });
      nav.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.cat === now));
    };
    // Press and hold for skin tones.
    scroll.onpointerdown = (ev) => {
      closeSkins(); held = false; const b = ev.target.closest(".nce-grid button"); if (!b) return;
      const item = all.find((x) => x.emoji === b.textContent); if (!item?.skins) return;
      timer = setTimeout(() => {
        held = true; const bar = document.createElement("div"); bar.className = "nce-skins";
        [item.emoji, ...item.skins.slice(0, 5).map((s) => s.emoji)].forEach((e) => { const o = document.createElement("button"); o.type = "button"; o.textContent = e; o.onclick = () => { choose(e); closeSkins(); }; bar.appendChild(o); });
        root.appendChild(bar);
      }, 450);
    };
    scroll.onpointerup = scroll.onpointercancel = () => clearTimeout(timer);
    scroll.oncontextmenu = (e) => e.preventDefault();
    scroll.onclick = (ev) => { const b = ev.target.closest(".nce-grid button"); if (b && !held) choose(b.textContent); };
    search.oninput = () => draw(search.value.trim().toLowerCase());
    draw("");
  }
  window.NCEmoji = { mount, toggleSearch(panel) { const i = panel.querySelector(".nce input"); if (!i) return; i.hidden = !i.hidden; if (i.hidden) { i.value = ""; i.oninput(); } else i.focus(); } };
})();
