import { gate } from "./admin-gate-client.js";
const KEY = "nxgate:token";

/* Resolves true when the dashboard may open. */
export async function passGate(user, root) {
  let who;
  try { who = await gate(user, "whoami"); }
  catch (e) { if (e.status === 404) return true; /* Worker not updated yet */ root.textContent = "Cannot reach the admin server. Check your connection and reload."; return false; }
  if (!who.owner || !who.enabled) return true; // other staff, or not configured: unchanged behaviour
  let entry = null;
  try { entry = JSON.parse(sessionStorage.getItem("nxgate:entry")); sessionStorage.removeItem("nxgate:entry"); } catch {}
  if (!entry) {
    const token = sessionStorage.getItem(KEY);
    if (token && (await gate(user, "session", { token })).valid) return true;
    location.replace("index.html"); return false;
  }
  return new Promise((done) => {
    const field = (name, label, type = "password", extra = "required") => `<label style="display:block;text-align:left;margin:10px 0">${label}<input name="${name}" type="${type}" ${extra} autocomplete="off" style="display:block;width:100%;box-sizing:border-box;padding:12px;margin-top:4px;font-size:16px"></label>`;
    const step = (title, fields, button, submit) => {
      root.innerHTML = `<main class="gate"><form class="glass gate-card"><h1>${title}</h1>${fields}<p role="alert"></p><button class="btn primary">${button}</button></form></main>`;
      const form = root.querySelector("form");
      form.onsubmit = async (e) => {
        e.preventDefault(); const btn = form.querySelector("button"); btn.disabled = true;
        try { await submit({ ...Object.fromEntries(new FormData(form)), ticket: entry.ticket }); }
        catch (err) { form.querySelector("[role=alert]").textContent = err.message; btn.disabled = false; }
      };
      return form;
    };
    const open = (token) => { sessionStorage.setItem(KEY, token); done(true); };
    if (entry.registered) {
      step("Admin password", field("password", "Password") + `<details><summary>Change secret code or password</summary>${field("newCode", "New secret code", "text", "")}${field("newPassword", "New password", "password", "")}</details>`,
        "Open dashboard", async (v) => open((await gate(user, "login", v)).token));
      return;
    }
    const owner = () => step("Owner check", field("ownerPassword", "Original owner password"), "Finish registration", async (v) => open((await gate(user, "finish", v)).token));
    const finger = (challenge) => step("Fingerprint", "<p>Tap the button, then touch the sensor.</p>", "Scan fingerprint", async () => {
      if (!window.NetChatBio) throw new Error("Open this in the updated NetChat Android app.");
      const r = await new Promise((res) => { window.ncBio = res; window.NetChatBio.enroll(challenge); });
      if (r.error) throw new Error(r.error);
      await gate(user, "verify", { ...r, ticket: entry.ticket }); owner();
    });
    const form = step("Create admin account", field("password", "Admin password") + field("confirm", "Confirm password") + field("code", "Secret access code", "text"),
      "Continue", async (v) => finger((await gate(user, "register", v)).challenge));
    form.code.value = entry.code;
  });
}
