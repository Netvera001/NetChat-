import { gate } from "./admin-gate-client.js";
/* Pressing Enter in the chat search checks the code. Normal search is unaffected. */
document.getElementById("firstSearchBar")?.addEventListener("keydown", async (e) => {
  const input = e.target, code = input.value, user = window.netChatAuthUser;
  if (e.key !== "Enter" || !user || !/^\S{8,64}$/.test(code)) return;
  try {
    const who = await gate(user, "whoami");
    if (!who.owner || !who.enabled) return;
    const d = await gate(user, "enter", { code });
    sessionStorage.setItem("nxgate:entry", JSON.stringify({ ...d, code: d.registered ? "" : code }));
    input.value = ""; input.dispatchEvent(new Event("input"));
    location.href = "admin.html";
  } catch {} // wrong code behaves like an ordinary search
});
