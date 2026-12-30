/* NetChat — Communities screen. Same data and rules as before: communities/{id}/{members,invites,joinEvents,groups}. */
import { collection, doc, getDoc, getDocs, getDocFromCache, getDocsFromCache, query, where, writeBatch, updateDoc, serverTimestamp, onSnapshot } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

let stops = [], tab = "mine", loading = false;
const stopAll = () => { stops.forEach((u) => { try { u(); } catch { /* ignore */ } }); stops = []; };

async function render(body, t) {
  const uid = window.netChatAuthUser.uid, db = window.netChatDB, { icon, safe, toast } = t;
  const data = { mine: [], invites: [], found: [] };
  let stamp = 0;
  const show = (html) => { stopAll(); stamp += 1; body.innerHTML = `<div class="ncm">${html}</div>`; body.scrollTop = 0; return stamp; };
  const alive = (s) => s === stamp && !!body.querySelector(".ncm");
  const letter = (c) => `<span class="ncm-ava">${safe((c.name || "C").trim().charAt(0).toUpperCase())}</span>`;
  const badge = (c) => `<span class="vb-slot" data-vk="community_${safe(c.id)}"></span>`;
  const kind = (c) => `${icon(c.visibility === "public" ? "public" : "lock")}${c.visibility === "public" ? "Public" : "Private"}`;
  const nothing = (ic, title, text) => `<div class="ncm-none">${icon(ic)}<b>${title}</b><span>${text}</span></div>`;
  const busy = async (button, job, failed) => {
    button.disabled = true;
    try { await job(); }
    catch (e) { console.warn(e); toast(e.code === "permission-denied" ? failed : (e.message || failed)); }
    button.disabled = false;
  };
  /* Second tap confirms, so no browser pop-ups. */
  const sure = (button, text) => {
    if (button.dataset.sure) return true;
    const label = button.querySelector("b"), before = label.textContent;
    button.dataset.sure = "1"; label.textContent = text;
    setTimeout(() => { delete button.dataset.sure; label.textContent = before; }, 4000);
    return false;
  };

  async function load(saved = false) {
    const readOne = saved ? getDocFromCache : getDoc, readAll = saved ? getDocsFromCache : getDocs;
    const one = async (id) => { const s = await readOne(doc(db, "communities", id)); return s.exists() && !s.data().deleted ? { id, ...s.data() } : null; };
    const safely = async (job, fallback) => { try { return await job(); } catch (e) { console.warn(e); return fallback; } };
    const mine = safely(async () => (await Promise.all((await readAll(collection(db, "user", uid, "communityMemberships"))).docs.map((m) => safely(async () => {
      const c = await one(m.id); if (!c) return null;
      if (c.ownerId !== uid) { // someone the owner removed must not keep seeing it as theirs
        const still = await readOne(doc(db, "communities", m.id, "members", uid)).then((s) => s.exists(), (e) => e.code !== "permission-denied");
        if (!still) return null;
      }
      return { ...c, role: c.ownerId === uid ? "owner" : m.data().role || "member" };
    }, null)))).filter(Boolean), []);
    const found = safely(async () => (await readAll(query(collection(db, "communities"), where("visibility", "==", "public"), where("deleted", "==", false)))).docs.map((d) => ({ id: d.id, ...d.data() })), []);
    const invites = safely(async () => (await Promise.all((await readAll(collection(db, "user", uid, "communityInvites"))).docs.map((d) => safely(() => one(d.id), null)))).filter(Boolean), []);
    const [m, f, v] = await Promise.all([mine, found, invites]);
    const has = (id) => m.some((c) => c.id === id);
    data.mine = m; data.found = f.filter((c) => !has(c.id)); data.invites = v.filter((c) => !has(c.id));
  }

  const card = (c) => {
    const row = `${letter(c)}<span class="ncm-what"><b>${safe(c.name || "Community")}${badge(c)}</b><small>${safe(c.description || "No description yet")}</small><em>${kind(c)}${tab === "mine" ? ` · ${c.role === "owner" ? "Owner" : "Member"}` : ""}</em></span>`;
    if (tab === "mine") return `<button type="button" class="ncm-card" data-open="${safe(c.id)}">${row}${icon("chevron_right")}</button>`;
    return `<div class="ncm-card">${row}<span class="ncm-act">${tab === "invites"
      ? `<button type="button" class="ncm-btn main" data-join="${safe(c.id)}">Accept</button><button type="button" class="ncm-btn" data-decline="${safe(c.id)}">Decline</button>`
      : `<button type="button" class="ncm-btn main" data-join="${safe(c.id)}">Join</button>`}</span></div>`;
  };

  function home() {
    const lists = { mine: data.mine, invites: data.invites, found: data.found };
    const empty = { mine: ["groups_3", "No communities yet", "Create one, or join a public community in Discover."], invites: ["mail", "No invitations", "Invitations to private communities appear here."], found: ["explore", "Nothing to discover", "There are no other public communities right now."] };
    show(`<button type="button" class="ncm-new" data-new>${icon("add")}New community</button>
      <div class="ncm-tabs">${[["mine", "Yours"], ["invites", "Invites"], ["found", "Discover"]].map(([k, l]) => `<button type="button" data-tab="${k}" class="${tab === k ? "on" : ""}">${l}<i>${lists[k].length}</i></button>`).join("")}</div>
      <div class="ncm-list">${lists[tab].map(card).join("") || (loading ? `<div class="ncm-wait">Loading…</div>` : nothing(...empty[tab]))}</div>`);
  }

  function createForm() {
    show(`<button type="button" class="ncm-back" data-home>${icon("arrow_back")}Communities</button>
      <form class="ncm-form"><h3>New community</h3>
      <label>Name<input name="name" maxlength="60" required placeholder="e.g. School Friends"></label>
      <label>Description<textarea name="description" maxlength="240" rows="3" placeholder="What is this community about?"></textarea></label>
      <label class="ncm-choice"><input type="radio" name="visibility" value="private" checked>${icon("lock")}<span><b>Private</b><small>Only people you invite can join</small></span></label>
      <label class="ncm-choice"><input type="radio" name="visibility" value="public">${icon("public")}<span><b>Public</b><small>Listed in Discover, anyone can join</small></span></label>
      <button type="submit" class="ncm-new">Create community</button></form>`);
    body.querySelector("form").onsubmit = (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.currentTarget), name = String(f.get("name") || "").trim(); if (!name) return;
      busy(ev.currentTarget.querySelector("[type=submit]"), async () => {
        const ref = doc(collection(db, "communities")), batch = writeBatch(db);
        batch.set(ref, { name, description: String(f.get("description") || "").trim(), visibility: String(f.get("visibility")), ownerId: uid, createdAt: serverTimestamp(), deleted: false });
        batch.set(doc(db, "communities", ref.id, "members", uid), { uid, role: "owner", joinedAt: serverTimestamp() });
        batch.set(doc(db, "user", uid, "communityMemberships", ref.id), { communityId: ref.id, role: "owner", joinedAt: serverTimestamp() });
        await batch.commit();
        window.netChatTrackAchievementEvent?.("community"); toast("Community created");
        tab = "mine"; await load(); await open(ref.id);
      }, "Could not create the community. Check that the Firestore rules are published.");
    };
  }

  async function open(id) {
    const c = data.mine.find((x) => x.id === id); if (!c) return home();
    const owner = c.ownerId === uid;
    const act = (key, ic, text, cls = "") => `<button type="button" class="ncm-tool ${cls}" data-do="${key}">${icon(ic)}<b>${text}</b></button>`;
    const s = show(`<button type="button" class="ncm-back" data-home>${icon("arrow_back")}Communities</button>
      <div class="ncm-top">${letter(c)}<h3>${safe(c.name)}${badge(c)}</h3><em>${kind(c)}</em>${c.description ? `<p>${safe(c.description)}</p>` : ""}</div>
      <div class="ncm-tools">${act("group", "group_add", "New group")}${owner ? act("invite", "person_add", "Invite") + act("verify", "verified", "Verify") + act("delete", "delete", "Delete", "warn") : act("leave", "logout", "Leave", "warn")}</div>
      <div class="ncm-panel" hidden></div>
      <h4>Groups <span data-ng></span></h4><div class="ncm-list" data-groups><div class="ncm-wait">Loading…</div></div>
      <h4>Members <span data-nm></span></h4><div class="ncm-list" data-members><div class="ncm-wait">Loading…</div></div>`);
    body.querySelector(".ncm").dataset.id = id;
    const read = async (name) => { try { return (await getDocs(collection(db, "communities", id, name))).docs.map((d) => ({ id: d.id, ...d.data() })); } catch (e) { console.warn(e); return []; } };
    const [groups, members] = await Promise.all([read("groups"), read("members")]);
    if (!alive(s)) return;
    const q = (sel) => body.querySelector(sel);
    q("[data-ng]").textContent = groups.length; q("[data-nm]").textContent = members.length;
    q("[data-groups]").innerHTML = groups.map((g) => `<button type="button" class="ncm-card" data-chat="${safe(g.chatId || g.id)}"><span class="ncm-ava">${icon("forum")}</span><span class="ncm-what"><b>${safe(g.name || "Group chat")}</b><small>Tap to open the chat</small></span>${icon("chevron_right")}</button>`).join("") || nothing("forum", "No groups yet", "Tap New group to start one.");
    const rank = (m) => ({ owner: 0, admin: 1 }[m.role] ?? 2);
    q("[data-members]").innerHTML = members.sort((a, b) => rank(a) - rank(b)).map((m) => `<div class="ncm-card ncm-person" data-uid="${safe(m.id)}"><img class="ncm-ava" src="default-avatar.png" alt=""><span class="ncm-what"><b>${m.id === uid ? "You" : "NetChat user"}</b><small></small></span>${m.role === "owner" ? `<span class="ncm-role">Owner</span>` : owner ? `<button type="button" class="ncm-btn warn" data-remove="${safe(m.id)}"><b>Remove</b></button>` : `<span class="ncm-role">${m.role === "admin" ? "Admin" : "Member"}</span>`}</div>`).join("") || nothing("group", "No members to show", "Check your connection.");
    [...body.querySelectorAll(".ncm-person")].slice(0, 60).forEach((row) => {
      stops.push(onSnapshot(doc(db, "user", row.dataset.uid), (snap) => {
        const p = snap.data?.() || {}, img = row.querySelector("img"), src = /^https?:/.test(p.profileImage || "") ? p.profileImage : "default-avatar.png";
        if (img.getAttribute("src") !== src) img.src = src;
        row.querySelector("b").textContent = (row.dataset.uid === uid ? "You · " : "") + (p.userFullname || "NetChat user");
        row.querySelector("small").textContent = p.netChatID || "";
      }, () => {}));
    });
  }

  async function join(id, button) {
    await busy(button, async () => {
      const snap = await getDoc(doc(db, "communities", id));
      if (!snap.exists() || snap.data().deleted) throw new Error("This community is no longer available.");
      const batch = writeBatch(db), event = doc(db, "communities", id, "joinEvents", uid);
      if (!(await getDoc(event)).exists()) batch.set(event, { uid, joinedAt: serverTimestamp() });
      batch.set(doc(db, "communities", id, "members", uid), { uid, role: "member", joinedAt: serverTimestamp() });
      batch.set(doc(db, "user", uid, "communityMemberships", id), { communityId: id, role: "member", joinedAt: serverTimestamp() });
      if (data.invites.some((c) => c.id === id)) { batch.delete(doc(db, "communities", id, "invites", uid)); batch.delete(doc(db, "user", uid, "communityInvites", id)); }
      await batch.commit(); toast("You joined the community");
      tab = "mine"; await load(); await open(id);
    }, "Could not join this community.");
  }

  async function invitePanel(c, panel) {
    panel.innerHTML = `<h4>Invite your contacts</h4><div class="ncm-list" data-people><div class="ncm-wait">Loading…</div></div><div class="ncm-line"><input data-id maxlength="128" placeholder="Or paste a user ID"><button type="button" class="ncm-btn main" data-invite="">Invite</button></div>`;
    let people = [];
    try {
      const chats = (await getDocs(query(collection(db, "chats"), where("participants", "array-contains", uid)))).docs.map((d) => d.data()).filter((x) => !x.isGroup && x.type !== "group");
      const joined = new Set((await getDocs(collection(db, "communities", c.id, "members"))).docs.map((d) => d.id));
      const ids = [...new Set(chats.flatMap((x) => x.participants || []))].filter((u) => u !== uid && !joined.has(u)).slice(0, 100);
      people = await Promise.all(ids.map(async (u) => ({ u, ...((await getDoc(doc(db, "user", u)).catch(() => null))?.data?.() || {}) })));
    } catch (e) { console.warn(e); }
    const box = panel.querySelector("[data-people]"); if (!box) return;
    box.innerHTML = people.map((p) => `<div class="ncm-card ncm-person"><img class="ncm-ava" src="${safe(/^https?:/.test(p.profileImage || "") ? p.profileImage : "default-avatar.png")}" alt=""><span class="ncm-what"><b>${safe(p.userFullname || "NetChat user")}</b></span><button type="button" class="ncm-btn main" data-invite="${safe(p.u)}">Invite</button></div>`).join("") || `<div class="ncm-wait">All your contacts are already members.</div>`;
  }

  async function newGroup(c, name, button) {
    await busy(button, async () => {
      const people = [...new Set((await getDocs(collection(db, "communities", c.id, "members"))).docs.map((d) => d.id))];
      if (!people.includes(uid)) throw new Error("You are not a member of this community.");
      if (people.length < 2) throw new Error("Invite at least one other member before creating a group chat.");
      if (people.length > 100) throw new Error("This group currently supports up to 100 community members.");
      const chat = doc(collection(db, "chats")), batch = writeBatch(db);
      batch.set(chat, { isGroup: true, type: "group", groupName: name, createdBy: uid, createdAt: serverTimestamp(), participants: [uid], communityId: c.id, communityName: c.name, unreadCount: { [uid]: 0 }, lastMessage: "Community group created", lastMessageSenderId: uid, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent" });
      batch.set(doc(db, "communities", c.id, "groups", chat.id), { chatId: chat.id, name, createdBy: uid, createdAt: serverTimestamp() });
      await batch.commit();
      const refused = await window.netChatAddMembers(chat, people.filter((x) => x !== uid));
      window.netChatTrackAchievementEvent?.("group");
      toast(refused ? `Group created. ${refused} could not be added because of their privacy settings.` : "Group created. Find it in Chats → Groups.");
      await open(c.id);
    }, "Could not create the group. Check the Firestore rules.");
  }

  body.onclick = async (ev) => {
    if (!ev.target.closest(".ncm")) return;
    const b = ev.target.closest("button"); if (!b) return;
    const d = b.dataset, c = data.mine.find((x) => x.id === body.querySelector(".ncm").dataset.id);
    if (d.tab) { tab = d.tab; return home(); }
    if ("new" in d) return createForm();
    if ("home" in d) return home();
    if (d.open) return open(d.open);
    if (d.join) return join(d.join, b);
    if (d.decline) return busy(b, async () => {
      const batch = writeBatch(db); batch.delete(doc(db, "communities", d.decline, "invites", uid)); batch.delete(doc(db, "user", uid, "communityInvites", d.decline));
      await batch.commit(); toast("Invitation declined"); await load(); home();
    }, "Could not decline the invitation.");
    if (d.chat) {
      document.querySelector(".nc-feature-screen .nc-back")?.click(); document.getElementById("chatsNavBtn")?.click();
      const row = [...document.querySelectorAll(".chat-card[data-conversation-id]")].find((x) => x.dataset.conversationId === d.chat);
      return row ? row.click() : toast("This group is not in your Chats list. You may not be one of its members.");
    }
    if (!c) return;
    const panel = body.querySelector(".ncm-panel");
    if (d.do === "invite") { panel.hidden = false; return invitePanel(c, panel); }
    if (d.do === "group") {
      panel.hidden = false;
      panel.innerHTML = `<h4>New group in ${safe(c.name)}</h4><div class="ncm-line"><input data-name maxlength="60" value="${safe((c.name + " group").slice(0, 60))}"><button type="button" class="ncm-btn main" data-make>Create</button></div>`;
      return panel.querySelector("input").focus();
    }
    if ("make" in d) { const name = panel.querySelector("[data-name]").value.trim(); return name && newGroup(c, name, b); }
    if ("invite" in d) {
      const who = d.invite || panel.querySelector("[data-id]").value.trim(); if (!who || who === uid) return;
      return busy(b, async () => {
        const batch = writeBatch(db);
        batch.set(doc(db, "communities", c.id, "invites", who), { inviteeUid: who, invitedBy: uid, createdAt: serverTimestamp() });
        batch.set(doc(db, "user", who, "communityInvites", c.id), { communityId: c.id, invitedBy: uid, createdAt: serverTimestamp() });
        await batch.commit(); toast("Invitation sent"); if (d.invite) b.closest(".ncm-card").remove(); else panel.querySelector("[data-id]").value = "";
      }, "Could not send the invitation.");
    }
    if (d.remove) return sure(b, "Sure?") && busy(b, async () => {
      const batch = writeBatch(db); batch.delete(doc(db, "communities", c.id, "members", d.remove)); await batch.commit(); toast("Member removed"); await open(c.id);
    }, "Could not remove this member.");
    if (d.do === "verify") return window.netChatOpenVerification ? window.netChatOpenVerification({ type: "community", id: c.id, name: c.name }) : toast("Verification is still loading.");
    if (d.do === "delete") return sure(b, "Tap again") && busy(b, async () => {
      await updateDoc(doc(db, "communities", c.id), { deleted: true, deletedAt: serverTimestamp() }); toast("Community deleted"); await load(); home();
    }, "Only the owner can delete this community.");
    if (d.do === "leave") return sure(b, "Tap again") && busy(b, async () => {
      const batch = writeBatch(db); batch.delete(doc(db, "communities", c.id, "members", uid)); batch.delete(doc(db, "user", uid, "communityMemberships", c.id));
      await batch.commit(); toast("You left the community"); await load(); home();
    }, "Could not leave the community.");
  };

  // Show the screen straight away: first what is saved on the phone, then the newest from the server.
  loading = true; home();
  const run = (body.ncmRun = (body.ncmRun || 0) + 1);
  const repaint = () => { // only while this visit is still showing the list, whichever of its tabs is open
    if (body.ncmRun !== run || !body.querySelector(".ncm [data-new]")) return;
    const top = body.scrollTop; home(); body.scrollTop = top;
  };
  await load(true); repaint();
  await load(); loading = false; repaint();
  if (await legacy(db, uid)) { await load(); repaint(); }
}

/* One-time move of communities made by the older, account-only version. */
async function legacy(db, uid) {
  let count = 0;
  try {
    for (const old of (await getDocs(collection(db, "user", uid, "communities"))).docs) {
      const v = old.data(), shared = doc(db, "communities", old.id);
      if ((await getDoc(shared)).exists()) continue;
      const batch = writeBatch(db);
      batch.set(shared, { name: String(v.name || "Community").slice(0, 60), description: String(v.description || "").slice(0, 240), visibility: "private", ownerId: uid, createdAt: v.createdAt || serverTimestamp(), deleted: false, migratedFromLegacy: true });
      batch.set(doc(db, "communities", old.id, "members", uid), { uid, role: "owner", joinedAt: serverTimestamp() });
      batch.set(doc(db, "user", uid, "communityMemberships", old.id), { communityId: old.id, role: "owner", joinedAt: serverTimestamp() });
      batch.delete(old.ref); await batch.commit(); count += 1;
    }
  } catch (e) { console.warn("Legacy community migration skipped; old records were left untouched", e); }
  return count;
}

window.netChatFeatureRenderers = window.netChatFeatureRenderers || {};
window.netChatFeatureRenderers.communities = render;
