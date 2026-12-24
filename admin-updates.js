import { F, db, S, can, $, esc, toast, friendlyError, confirmDialog, auditInBatch, lazyListener, fmtDate } from "./admin-core.js";

const next = (v) => (v ? (/\d+$/.test(v) ? v.replace(/\d+$/, (n) => String(+n + 1)) : v + ".1") : "1");

export default async function render(view) {
  if (!can("settings")) { view.innerHTML = `<p class="mute">Only owners and administrators can publish updates.</p>`; return; }
  const ref = F.doc(db, "appConfig", "web");
  view.innerHTML = `<section class="glass upd">
    <h3>App updates</h3>
    <p class="mute">Upload your new files to your website first. Then publish a new version number, and open signed-in apps will check for the new files.</p>
    <dl><dt>Live version</dt><dd id="updNow">Loading…</dd><dt>Last published</dt><dd id="updAt">—</dd></dl>
    <label class="fld">New version<input id="updVal" maxlength="30" autocomplete="off"></label>
    <button class="btn primary" id="updGo" disabled>Publish update</button>
  </section>`;
  const input = $("#updVal", view), go = $("#updGo", view);
  let current = "", suggested = "";
  lazyListener(F.onSnapshot(ref, (snap) => {
    if (!$("#updNow", view)) return;
    const d = snap.data() || {};
    current = String(d.version ?? "");
    $("#updNow", view).textContent = current || "Not set";
    $("#updAt", view).textContent = d.updatedAt ? fmtDate(d.updatedAt) : "—";
    if (input.value === suggested) input.value = suggested = next(current);
    go.disabled = false;
  }, (e) => toast(friendlyError(e, "read the live version"), "err")));

  go.onclick = async () => {
    const version = input.value.trim();
    if (!version || version === current) return toast("Enter a version different from the live one.", "err");
    const res = await confirmDialog({ title: `Publish version ${version}?`, body: `<p>Open apps will check for new files and reload when it is safe to do so.</p>`, confirmLabel: "Publish update" });
    if (!res.ok) return;
    go.disabled = true;
    try {
      const batch = F.writeBatch(db);
      batch.set(ref, { version, updatedAt: F.serverTimestamp(), updatedBy: S.user.uid }, { merge: true });
      auditInBatch(batch, "app_update_published", "web", "", { from: current, to: version }, "appConfig");
      await batch.commit();
      toast(`Published version ${version}.`);
    } catch (e) { toast(friendlyError(e, "publish the update"), "err"); }
    go.disabled = false;
  };
}
