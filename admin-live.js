import { F, db, S, can, $, esc, toast, friendlyError, confirmDialog, auditInBatch, lazyListener } from "./admin-core.js";

export async function render(view) {
  if (!can("settings")) { view.innerHTML = `<p class="mute">Only owners and administrators can change this.</p>`; return; }
  const ref = F.doc(db, "appConfig", "live");
  view.innerHTML = `<section class="glass upd">
    <h3>Maintenance and notice</h3>
    <p class="mute">Changes reach open, signed-in apps within seconds.</p>
    <label><input type="checkbox" id="lvOn"> Show the maintenance screen</label>
    <label class="fld">Maintenance message<textarea id="lvMsg" rows="3" maxlength="300"></textarea></label>
    <label class="fld">Notice bar (leave empty to hide)<textarea id="lvNote" rows="2" maxlength="200"></textarea></label>
    <button class="btn primary" id="lvSave" disabled>Save changes</button>
  </section>`;
  roomLimits(view);
  const on = $("#lvOn", view), msg = $("#lvMsg", view), note = $("#lvNote", view), save = $("#lvSave", view);
  let loaded = false;
  lazyListener(F.onSnapshot(ref, (s) => {
    if (loaded || s.metadata.fromCache) return;
    const d = s.data() || {};
    on.checked = !!d.maintenance; msg.value = d.message || ""; note.value = d.notice || "";
    loaded = true; save.disabled = false;
  }, (e) => toast(friendlyError(e, "read these settings"), "err")));

  save.onclick = async () => {
    const data = { maintenance: on.checked, message: msg.value.trim(), notice: note.value.trim() };
    const res = await confirmDialog({ title: "Save changes?", body: `<p>${data.maintenance ? "Everyone using NetChat will see the maintenance screen." : "The maintenance screen will be off."}</p>`, confirmLabel: "Save changes", danger: data.maintenance });
    if (!res.ok) return;
    save.disabled = true;
    try {
      const batch = F.writeBatch(db);
      batch.set(ref, { ...data, updatedAt: F.serverTimestamp(), updatedBy: S.user.uid });
      auditInBatch(batch, "live_settings_changed", "live", "", { maintenance: data.maintenance, notice: data.notice }, "appConfig");
      await batch.commit();
      toast("Changes saved.");
    } catch (e) { toast(friendlyError(e, "save changes"), "err"); }
    save.disabled = false;
  };
}

/* Live Rooms limits: read by the netchat-calls server each time someone creates or joins a room. */
function roomLimits(view) {
  const ref = F.doc(db, "appConfig", "liveRooms");
  view.insertAdjacentHTML("beforeend", `<section class="glass upd">
    <h3>Live Rooms limits</h3>
    <p class="mute">Applies to people joining from now on. Every listener uses audio minutes from your LiveKit plan.</p>
    <label><input type="checkbox" id="lrOn" checked> Live Rooms are switched on</label>
    <label class="fld">Most listeners per room (1–1000)<input id="lrMax" type="number" inputmode="numeric" min="1" max="1000" step="1" value="30"></label>
    <label class="fld">Longest room in minutes (5–720)<input id="lrMin" type="number" inputmode="numeric" min="5" max="720" step="1" value="60"></label>
    <button class="btn primary" id="lrSave" disabled>Save limits</button>
  </section>`);
  const on = $("#lrOn", view), max = $("#lrMax", view), min = $("#lrMin", view), save = $("#lrSave", view);
  let loaded = false;
  lazyListener(F.onSnapshot(ref, (s) => {
    if (loaded || s.metadata.fromCache) return;
    const d = s.data();
    if (d) { on.checked = d.enabled !== false; max.value = d.maxListeners; min.value = d.maxMinutes; }
    loaded = true; save.disabled = false;
  }, (e) => toast(friendlyError(e, "read the room limits"), "err")));

  save.onclick = async () => {
    const data = { enabled: on.checked, maxListeners: Number(max.value), maxMinutes: Number(min.value) };
    const ok = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
    if (!ok(data.maxListeners, 1, 1000) || !ok(data.maxMinutes, 5, 720)) return toast("Use 1–1000 listeners and 5–720 minutes.", "err");
    const res = await confirmDialog({ title: "Save room limits?", body: `<p>${data.enabled ? `Up to ${data.maxListeners} listeners, ${data.maxMinutes} minutes per room.` : "Nobody will be able to create or join a room."}</p>`, confirmLabel: "Save limits", danger: !data.enabled });
    if (!res.ok) return;
    save.disabled = true;
    try {
      const batch = F.writeBatch(db);
      batch.set(ref, data);
      auditInBatch(batch, "live_room_limits_changed", "liveRooms", "", data, "appConfig");
      await batch.commit();
      toast("Room limits saved.");
    } catch (e) { toast(friendlyError(e, "save the room limits"), "err"); }
    save.disabled = false;
  };
}
