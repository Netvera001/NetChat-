// NetChat actions. The model may only *propose* one; the server validates it against this allowlist, and the
// browser executes it with the signed-in user's own Firestore permissions after the user confirms. A model can never
// run anything outside this list, and nothing here touches other users, messages or admin data.
const CHOICE = ["Everyone", "Contacts", "Nobody"];
export const ACTIONS = {
  set_privacy: { label: "Change a privacy setting", risk: "confirm", validate: (a) => {
      if (["typing", "readReceipts"].includes(a.key) && typeof a.value === "boolean") return { key: a.key, value: a.value };
      if (["lastSeen", "pfp", "grpInv"].includes(a.key) && CHOICE.includes(a.value)) return { key: a.key, value: a.value };
      return null; } },
  set_local_setting: { label: "Change an app setting on this device", risk: "confirm", validate: (a) => {
      const T = ["msgNotif", "grpNotif", "previews"];
      if (T.includes(a.key) && typeof a.value === "boolean") return { key: a.key, value: a.value };
      if (a.key === "vibrate" && ["Default", "Long", "Off"].includes(a.value)) return { key: a.key, value: a.value };
      return null; } },
  open_settings: { label: "Open a settings page", risk: "none", validate: (a) =>
      ["profile", "account", "privacy", "chats", "notifications", "appearance", "storage", "groups", "help", "about"].includes(a.page) ? { page: a.page } : null },
  open_screen: { label: "Open a screen", risk: "none", validate: (a) =>
      ["new_group", "add_contact", "channels", "communities", "starred", "scheduled"].includes(a.screen) ? { screen: a.screen } : null }
};
const TAG = /<vera-action>([\s\S]*?)<\/vera-action>/i;
/** Extracts and validates an optional action block. Returns {text, action|null}. Text never contains the raw block. */
export function extractAction(raw) {
  let text = String(raw || ""), action = null;
  const m = TAG.exec(text);
  if (m) {
    text = text.replace(/<vera-action>[\s\S]*?<\/vera-action>/gi, "").trim();
    try {
      const a = JSON.parse(m[1].trim()); const def = ACTIONS[a?.type];
      const args = def?.validate(a.args || {});
      if (def && args) action = { type: a.type, args, label: def.label, needsConfirm: def.risk !== "none" };
    } catch { /* malformed => ignored, never executed */ }
  }
  return { text, action };
}
export const ACTION_HELP = `Supported NetChat actions (use ONLY when the user clearly asks you to change/open something; otherwise omit):
<vera-action>{"type":"set_privacy","args":{"key":"typing|readReceipts","value":true|false}}</vera-action>
<vera-action>{"type":"set_privacy","args":{"key":"lastSeen|pfp|grpInv","value":"Everyone|Contacts|Nobody"}}</vera-action>
<vera-action>{"type":"set_local_setting","args":{"key":"msgNotif|grpNotif|previews","value":true|false}}</vera-action>
<vera-action>{"type":"open_settings","args":{"page":"profile|account|privacy|chats|notifications|appearance|storage|groups|help|about"}}</vera-action>
<vera-action>{"type":"open_screen","args":{"screen":"new_group|add_contact|channels|communities|starred|scheduled"}}</vera-action>
Put at most ONE block at the very end. Say you are PREPARING the change; the app asks the user to confirm and only then does it. Never say it is already done.`;
