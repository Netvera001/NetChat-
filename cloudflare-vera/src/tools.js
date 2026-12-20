// NetChat actions. The model may only *propose* them; the server validates every one against this allowlist, and the
// browser executes them with the signed-in user's own Firestore permissions after the user confirms. A model can never
// run anything outside this list, and nothing here touches other users, messages, passwords or admin data.
const CHOICE = ["Everyone", "Contacts", "Nobody"];
const THEMES = ["midnight", "abyss", "aurora", "ocean", "ember"];
const WALLPAPERS = ["", "grid", "dusk", "ocean", "forest", "ember", "slate", "black"];
const bool = (v) => typeof v === "boolean";
const oneOf = (list) => (v) => list.includes(v);

/** Every NetChat preference Vera may change (mirrors window.netChatPrefs in settings-suite.js). */
export const PREFS = {
  theme: { label: "Theme", ok: oneOf(THEMES) },
  accent: { label: "Accent colour", ok: (v) => typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) },
  fontSize: { label: "Font size", ok: oneOf(["Small", "Default", "Large", "Extra Large"]) },
  wallpaper: { label: "Chat wallpaper", ok: oneOf(WALLPAPERS) },
  chatBubble: { label: "Bubble style", ok: oneOf(["round", "sharp", "soft"]) },
  showTicks: { label: "Message ticks", ok: bool },
  enterSend: { label: "Enter key sends", ok: bool },
  mediaVisibility: { label: "Show media in gallery", ok: bool },
  previews: { label: "Chat-list previews", ok: bool },
  msgNotif: { label: "Message notifications", ok: bool },
  grpNotif: { label: "Group message sounds", ok: bool },
  vibrate: { label: "Vibration", ok: oneOf(["Default", "Long", "Off"]) },
  autoDl: { label: "Media auto-download on mobile data", ok: oneOf(["All", "Photos Only", "Wi-Fi Only", "Never"]) },
  dataMode: { label: "Data mode", ok: oneOf(["Normal", "Data Saver"]) }
};
export const SCREENS = ["new_group", "add_contact", "channels", "communities", "starred", "scheduled", "achievements", "broadcast", "linked_devices", "my_qr", "scan_qr", "sound_settings", "verification"];
export const SOUND_KEYS = ["sent", "received", "typing", "call"];
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

export const ACTIONS = {
  set_pref: { label: "Change an app setting", risk: "confirm", validate: (a) => {
      if (a.key === "sounds" && SOUND_KEYS.includes(a.sound) && bool(a.value)) return { key: "sounds", sound: a.sound, value: a.value };
      const d = PREFS[a.key]; return d && d.ok(a.value) ? { key: a.key, value: a.value } : null; } },
  set_privacy: { label: "Change a privacy setting", risk: "confirm", validate: (a) => {
      if (["typing", "readReceipts"].includes(a.key) && bool(a.value)) return { key: a.key, value: a.value };
      if (["lastSeen", "pfp", "grpInv"].includes(a.key) && CHOICE.includes(a.value)) return { key: a.key, value: a.value };
      return null; } },
  set_profile: { label: "Update your profile", risk: "confirm", validate: (a) => {
      const out = {};
      if (typeof a.name === "string" && clean(a.name, 80).length >= 2) out.name = clean(a.name, 80);
      if (typeof a.about === "string") out.about = clean(a.about, 200);
      if (typeof a.signature === "string") out.signature = clean(a.signature, 100);
      return Object.keys(out).length ? out : null; } },
  create_group: { label: "Start a new group", risk: "none", validate: (a) => clean(a.name, 60) ? { name: clean(a.name, 60) } : null },
  list_blocked: { label: "Show blocked users", risk: "none", validate: () => ({}) },
  unblock: { label: "Unblock a user", risk: "confirm", validate: (a) => clean(a.name, 60) ? { name: clean(a.name, 60) } : null },
  open_settings: { label: "Open a settings page", risk: "none", validate: (a) =>
      ["profile", "account", "privacy", "chats", "notifications", "appearance", "storage", "groups", "help", "about"].includes(a.page) ? { page: a.page } : null },
  open_screen: { label: "Open a screen", risk: "none", validate: (a) =>
      SCREENS.includes(a.screen) ? { screen: a.screen } : null }
};
// Older action names still validate, mapped onto the current ones.
const ALIAS = {
  set_local_setting: (a) => ({ type: "set_pref", args: a }),
  set_theme: (a) => ({ type: "set_pref", args: { key: "theme", value: a.id } }),
  set_font_size: (a) => ({ type: "set_pref", args: { key: "fontSize", value: a.size } }),
  set_about: (a) => ({ type: "set_profile", args: { about: a.text } })
};
const TAG = /<vera-action>([\s\S]*?)<\/vera-action>/gi;
/** Extracts and validates up to 4 action blocks. Returns {text, actions[], action|null}. Text never contains a raw block. */
export function extractAction(raw) {
  let text = String(raw || ""), actions = [];
  for (const m of text.matchAll(TAG)) {
    if (actions.length >= 4) break;
    try {
      let a = JSON.parse(m[1].trim());
      if (ALIAS[a?.type]) a = ALIAS[a.type](a.args || {});
      const def = ACTIONS[a?.type], args = def?.validate(a.args || {});
      if (def && args) actions.push({ type: a.type, args, label: def.label, needsConfirm: def.risk !== "none" });
    } catch { /* malformed => ignored, never executed */ }
  }
  text = text.replace(TAG, "").replace(/<vera-action>[\s\S]*$/i, "").trim();
  return { text, actions, action: actions[0] || null };
}
export const ACTION_HELP = `NetChat actions. Use them ONLY when the user clearly asks you to change, open or show something; otherwise omit. Put the blocks at the very end (at most 4), one per change:
<vera-action>{"type":"set_pref","args":{"key":"theme","value":"midnight|abyss|aurora|ocean|ember"}}</vera-action> (all themes are dark; there is no light mode)
<vera-action>{"type":"set_pref","args":{"key":"fontSize","value":"Small|Default|Large|Extra Large"}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"accent","value":"#RRGGBB"}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"wallpaper","value":"|grid|dusk|ocean|forest|ember|slate|black"}}</vera-action> (empty = default)
<vera-action>{"type":"set_pref","args":{"key":"chatBubble","value":"round|sharp|soft"}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"showTicks|enterSend|mediaVisibility|previews|msgNotif|grpNotif","value":true|false}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"vibrate","value":"Default|Long|Off"}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"autoDl","value":"All|Photos Only|Wi-Fi Only|Never"}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"dataMode","value":"Normal|Data Saver"}}</vera-action>
<vera-action>{"type":"set_pref","args":{"key":"sounds","sound":"sent|received|typing|call","value":true|false}}</vera-action>
<vera-action>{"type":"set_privacy","args":{"key":"typing|readReceipts","value":true|false}}</vera-action>
<vera-action>{"type":"set_privacy","args":{"key":"lastSeen|pfp|grpInv","value":"Everyone|Contacts|Nobody"}}</vera-action>
<vera-action>{"type":"set_profile","args":{"name":"optional","about":"optional, up to 200 chars","signature":"optional, up to 100 chars"}}</vera-action>
<vera-action>{"type":"create_group","args":{"name":"group name"}}</vera-action> (opens the group form; the user picks members and creates it)
<vera-action>{"type":"list_blocked","args":{}}</vera-action>
<vera-action>{"type":"unblock","args":{"name":"exact name of the blocked user"}}</vera-action>
<vera-action>{"type":"open_settings","args":{"page":"profile|account|privacy|chats|notifications|appearance|storage|groups|help|about"}}</vera-action>
<vera-action>{"type":"open_screen","args":{"screen":"new_group|add_contact|channels|communities|starred|scheduled|achievements|broadcast|linked_devices|my_qr|scan_qr|sound_settings|verification"}}</vera-action>
To change the profile photo, password or email, use open_settings (the user does it there). You cannot read or send messages, delete accounts or change anything else. Say you are PREPARING the change; the app asks the user to confirm and only then does it. Never say it is already done.`;
