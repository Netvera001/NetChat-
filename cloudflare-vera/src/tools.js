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
  set_about: { label: "Change your About text", risk: "confirm", validate: (a) => typeof a.text === "string" && a.text.trim() && a.text.trim().length <= 139 ? { text: a.text.trim() } : null },
  set_theme: { label: "Change the theme", risk: "confirm", validate: (a) => ["midnight", "abyss", "aurora", "ocean", "ember"].includes(a.id) ? { id: a.id } : null },
  set_font_size: { label: "Change the font size", risk: "confirm", validate: (a) => ["Small", "Default", "Large", "Extra Large"].includes(a.size) ? { size: a.size } : null },
  create_group: { label: "Start a new group", risk: "none", validate: (a) => typeof a.name === "string" && a.name.trim() ? { name: a.name.trim().slice(0, 60) } : null },
  list_blocked: { label: "Show blocked users", risk: "none", validate: () => ({}) },
  unblock: { label: "Unblock a user", risk: "confirm", validate: (a) => typeof a.name === "string" && a.name.trim() ? { name: a.name.trim().slice(0, 60) } : null },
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
<vera-action>{"type":"set_about","args":{"text":"up to 139 characters"}}</vera-action>
<vera-action>{"type":"set_theme","args":{"id":"midnight|abyss|aurora|ocean|ember"}}</vera-action> (all themes are dark; there is no light mode)
<vera-action>{"type":"set_font_size","args":{"size":"Small|Default|Large|Extra Large"}}</vera-action>
<vera-action>{"type":"create_group","args":{"name":"group name"}}</vera-action> (opens the group form; the user picks members and creates it)
<vera-action>{"type":"list_blocked","args":{}}</vera-action>
<vera-action>{"type":"unblock","args":{"name":"exact name of the blocked user"}}</vera-action>
To change a profile picture, use open_settings with page "profile"; the user picks the photo.
Put at most ONE block at the very end. Say you are PREPARING the change; the app asks the user to confirm and only then does it. Never say it is already done.`;
