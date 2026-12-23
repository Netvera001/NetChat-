/* Every place Vera can open. The list is built from the app itself each time it is asked, so new
 * settings pages, menu items and tabs appear automatically. A new screen that is none of those only needs:
 *   <button data-vera="Name of screen" data-vera-words="other words, more words">   — or —
 *   window.netChatRegisterPlace({ name: "Name", words: ["other words"], open: () => {} });               */
(() => {
  const extra = [];
  window.netChatRegisterPlace = (place) => extra.push(place);
  const $ = (s) => document.querySelector(s);
  const click = (s) => () => { const el = $(s); if (!el) throw new Error("That screen isn't ready yet."); el.click(); };
  const call = (fn, ...args) => () => { if (typeof window[fn] !== "function") throw new Error("That screen is still loading. Try again."); window[fn](...args); };
  const feature = (id) => call("netChatOpenFeature", id);
  const view = (name) => () => { window.netChatOpenSettings?.(); if (!window.NXSuite?.openView) throw new Error("Settings isn't ready yet."); window.NXSuite.openView(name); };
  const text = (el) => [...el.childNodes].filter((n) => !n.classList?.contains("material-symbols-outlined") && !n.classList?.contains("badge")).map((n) => n.textContent).join(" ").replace(/\s+/g, " ").trim();
  const P = (name, open, words = []) => ({ name, open, words });

  // Other ways people say the name of a settings page.
  const WORDS = {
    "profile.home": ["profile"], "profile.edit": ["username", "name", "bio", "about me"], "profile.photo": ["profile picture", "profile pic", "picture", "dp", "photo"],
    "account.home": ["account"], "account.info": ["email", "account info"], "account.password": ["password"], "account.security": ["security", "sessions"],
    "privacy.home": ["privacy", "last seen", "read receipts", "typing indicator", "who can see my profile", "group invitations"], "privacy.blocked": ["blocked", "blocked contacts", "block list"],
    "chats.home": ["chat", "chats settings"], "chats.settings": ["chat settings"], "chats.wallpaper": ["wallpaper"], "chats.archived": ["archive", "archived"], "chats.starred": ["starred", "starred message"], "chats.export": ["export chat", "export data"],
    "notifications.home": ["notification", "notifications"], "appearance.home": ["appearance", "display"], "appearance.theme": ["theme", "themes", "dark mode"], "appearance.chat": ["bubbles", "message bubbles"], "appearance.font": ["font", "text size"],
    "storage.home": ["storage and data", "data and storage"], "storage.dashboard": ["storage", "storage usage"], "storage.autodl": ["auto download", "media download"], "storage.data": ["data usage", "data saver"], "storage.cache": ["cache", "clear cache"],
    "help.home": ["help", "support", "help and support"], "help.center": ["help centre"], "help.contact": ["contact support", "customer care"], "help.report": ["report", "report a problem", "report bug"],
    "about.home": ["about", "about netchat", "version"], "about.terms": ["terms", "terms and conditions"], "about.privacy": ["policy"],
  };
  const fixed = [
    P("Settings", () => { window.NXSuite?.deactivate?.(); $("#subPage")?.classList.remove("open"); window.netChatOpenSettings?.(); }, ["setting", "app settings"]),
    P("Chats", click("#chatsNavBtn"), ["home", "chat list", "main screen"]), P("Updates", click("#updatesNavBtn"), ["status", "statuses", "stories", "my status"]),
    P("Communities", click("#communitiesNavBtn"), ["community"]), P("Calls", click("#callsNavBtn"), ["call history", "call log"]),
    P("Channels", call("netChatOpenChannels"), ["channel", "discover channels"]), P("My QR code", call("netChatOpenMyQR"), ["qr", "qr code", "my qr"]),
    P("Scan QR code", call("netChatOpenScanQR"), ["scan qr", "scanner", "scan a qr code"]), P("Verification", call("netChatOpenVerification", { type: "user" }), ["verify", "verify my account", "get verified", "verification badge"]),
    P("Sound settings", call("netChatOpenSoundSettings"), ["sound", "sounds", "ringtone"]), P("Voice status", call("netChatOpenVoiceStatus"), ["record voice status"]),
    P("Default message timer", click("#defaultTimerRow"), ["disappearing messages", "message timer", "disappearing message"]),
    P("Add contact", click("#btnAddContact"), ["add a contact", "new contact", "add friend"]),
    P("New group", click('.mi[data-act="newGroup"]'), ["create group", "create a group", "new group chat"]),
    P("Groups", () => { $("#chatsNavBtn")?.click(); const chip = [...document.querySelectorAll("button, .chip, .filter-chip")].find((b) => b.textContent.trim() === "Groups" && b.offsetParent); if (chip) chip.click(); }, ["group", "my groups", "group chats"]),
    P("Chat backup", feature("chatBackup"), ["backup", "backup and storage", "back up"]), P("Linked devices", feature("linkedDevices"), ["devices", "linked accounts"]),
    P("Broadcast lists", feature("broadcast"), ["broadcast", "new broadcast"]), P("Achievements", feature("achievements"), ["achievement", "trophies"]),
    P("Scheduled messages", feature("scheduled"), ["scheduled"]),
  ];

  function chatPlaces() {
    return [...document.querySelectorAll("#chatList .chat-card")].map((card) => {
      const h = card.querySelector("h3");
      return h ? { name: h.textContent.trim(), chat: true, words: [], open: () => { $("#chatsNavBtn")?.click(); card.click(); } } : null;
    }).filter((p) => p && p.name);
  }
  function places() {
    const list = [...fixed, ...extra];
    for (const v of window.NXSuite?.listViews?.() || []) list.push(P(v.title, view(v.name), WORDS[v.name] || []));
    document.querySelectorAll(".mi[data-act]").forEach((b) => { if (b.dataset.act !== "markRead" && text(b)) list.push(P(text(b), () => b.click())); });
    document.querySelectorAll("[data-vera]").forEach((el) => list.push(P(el.dataset.vera, () => el.click(), (el.dataset.veraWords || "").split(",").map((w) => w.trim()).filter(Boolean))));
    return list;
  }
  const norm = (s) => String(s || "").toLowerCase().replace(/[’']s\b/g, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\b(the|my|me|a|an|netchat|please|pls|for me|now)\b/g, " ").replace(/\b(page|screen|section|menu|tab|option)\b/g, " ").replace(/\s+/g, " ").trim();
  const ASK = /^(?:(?:hey |hi )?vera[, ]+)?(?:(?:please|pls|kindly|can you|could you|would you|will you|help me|i want to|i need to|i wan|abeg)\s+)*(?:open(?: up)?|go to|goto|take me to|show(?: me)?|launch|bring up|navigate to|where (?:is|are|can i find)|see|view|check|change|edit|set)\s+(.+?)[.!?\s]*$/i;

  /* Returns the place a sentence asks to open, or null (then the question goes to the AI as usual). */
  window.netChatFindPlace = (sentence) => {
    const s = String(sentence || "").trim();
    const m = s.length <= 80 && ASK.exec(s);
    if (!m) return null;
    let target = m[1].trim();
    const person = /^(?:my )?(?:chat|conversation) (?:with|of) (.+)$/i.exec(target) || /^(.+?)(?:[’']s)? (?:chat|conversation)$/i.exec(target);
    const same = (p, t) => [p.name, ...p.words].some((w) => norm(w) === t);
    if (person) { const hit = chatPlaces().find((p) => norm(p.name) === norm(person[1])); if (hit) return hit; }
    const all = places();
    let t = norm(target);
    const exact = (x) => all.find((p) => same(p, x));
    return exact(t) || exact(t.replace(/ settings?$/, "")) || exact(t.replace(/^settings? (for|of) /, "")) || chatPlaces().find((p) => norm(p.name) === t) || null;
  };
  window.netChatListPlaces = () => places().map((p) => p.name);
})();
