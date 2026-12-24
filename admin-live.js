import { F, db, S, can, $, esc, toast, friendlyError, confirmDialog, auditInBatch, lazyListener } from "./admin-core.js";

export default async function render(view) {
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
