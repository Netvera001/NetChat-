// Rebuilds src/kb.json from NetChat's real source (menu.js settings) + curated, source-verified feature notes.
// Run:  node tools/build-kb.mjs   (from cloudflare-vera/). Re-run whenever NetChat gets new settings.
import fs from "node:fs";
const src = fs.readFileSync(new URL("../../menu.js", import.meta.url), "utf8");
const start = src.indexOf("SUBPAGES"); const body = src.slice(start, start + 14000);
const entries = []; let page = null, pageTitle = "";
for (const line of body.split("\n")) {
  const pm = /^\s{4}(\w+): \{\s*$/.exec(line);
  if (pm) { page = pm[1]; continue; }
  const tm = /title:\s*"([^"]+)"/.exec(line); if (tm && page && !/label:/.test(line)) pageTitle = tm[1];
  const lab = /label:\s*"([^"]+)"/.exec(line);
  if (lab && page) {
    const desc = /desc:\s*"([^"]+)"/.exec(line)?.[1] || "", key = /key:\s*"([^"]+)"/.exec(line)?.[1];
    const opts = /options:\s*\[([^\]]*)\]/.exec(line)?.[1]?.replace(/"/g, "").split(",").map((s) => s.trim());
    const type = /t:\s*"(\w+)"/.exec(line)?.[1];
    entries.push({ id: `settings.${page}.${(key || lab[1]).toLowerCase().replace(/\W+/g, "-")}`, title: lab[1], page, pageTitle, key, type, options: opts,
      text: `In Settings > ${pageTitle || page}: "${lab[1]}"${desc ? " — " + desc : ""}${opts ? ". Options: " + opts.join(", ") : type === "toggle" ? ". A switch (on/off)" : ""}.`, source: "menu.js" });
  }
}
const curated = [
  { id: "nav.settings", title: "Opening Settings", text: "Settings is a full page with sections: Profile, Account, Privacy, Chats, Notifications, Appearance, Storage, Groups, Help, and About. Tap a row to open its sub-page.", source: "index.html#settingsPage" },
  { id: "chat.new-group", title: "Create a group", text: "Open the New Chat menu (the floating button on the chat list, or the menu entry 'New Group') and choose New Group. Pick members, then create the group. The creator becomes a group administrator.", source: "index.html (data-act=newGroup)" },
  { id: "chat.add-contact", title: "Add a contact", text: "On the chat list use 'Add Contact'. NetChat sends a contact request; the other person must accept. Add contacts first before you can invite them to things that need contacts.", source: "index.html#btnAddContact" },
  { id: "channels.create", title: "Create a channel", text: "Channels are broadcast spaces: owners/admins publish, followers read. Open Channels, choose 'Create' (or 'Discover' to find existing ones), fill the 'New channel' form and tap 'Create channel'. Channels are separate from Groups and Communities.", source: "netchat-channels.js" },
  { id: "communities.nav", title: "Communities", text: "Communities have their own entry in the bottom navigation ('Communities'). Group administration and community management are limited to the stored administrators of that group or community; Vera can open the screen but cannot grant admin rights.", source: "index.html#communitiesNavBtn; firestore.rules" },
  { id: "feature.translation", title: "Message translation", text: "NetChat already translates individual messages. Open the message options on a message and choose translate, then pick a language. The bubble shows the translation with 'Show original' and 'Change language' buttons. It uses the free MyMemory service, so a daily free limit can be reached ('The free translation limit has been reached for now'); try again later. The original message is never changed or stored differently. Vera does not replace this feature; she explains it.", source: "netchat-features.js (Translate)" },
  { id: "feature.disappearing", title: "Disappearing messages", text: "In a chat's info/menu you can turn on Disappearing messages with a timer. In a 1:1 chat the other person is asked to accept; if they decline it stays on only for the person who asked.", source: "chat-menu.js" },
  { id: "feature.scheduled", title: "Scheduled messages", text: "You can schedule a message to be sent later (Schedule message). Scheduled messages are listed under 'Scheduled messages'. Scheduling relies on the app being able to send at that time.", source: "netchat-features.js" },
  { id: "feature.location", title: "Location sharing", text: "You can send your current location or share live location in a chat. Live location can pause while NetChat is in the background and stops if location permission is turned off. Only one live share per chat at a time.", source: "netchat-location.js" },
  { id: "feature.calls", title: "Calls", text: "NetChat supports voice and video calls in one-to-one chats and small groups. You cannot call someone you have blocked; unblock them first.", source: "netchat-calls.js" },
  { id: "feature.status", title: "Status updates", text: "'My status' and 'Create status' let you post a status (including text status). Statuses can be deleted ('Delete this status?'). Status visibility follows your status privacy settings.", source: "index.html" },
  { id: "feature.polls", title: "Polls", text: "Polls can be created in chats; votes are tallied live. A poll shows its question and options in the conversation.", source: "netchat-advanced.js / index.html" },
  { id: "safety.report", title: "Reporting and blocking", text: "Reports from chats and groups (including 'Report Group') are sent to NetChat staff. When you report, the last 20 messages at that moment are attached as evidence so staff can review without having general access to private chats. Blocked users cannot message or call you; manage them in Settings > Privacy > Blocked Users.", source: "ADMIN-SYSTEM-README.md" },
  { id: "safety.support", title: "Contacting support / appeals", text: "Settings > Help has Help Center, Contact NetChat Support and Report a Problem. If your account is restricted you will see a notice with a reason and an appeal form.", source: "index.html; netchat-account-guard.js" },
  { id: "account.recovery", title: "Password reset and recovery", text: "Use 'Forgot password' on the sign-in page to get an e-mail link, or Settings > Account > Change Password while signed in. Accounts require a verified e-mail address.", source: "auth.html; reset-password.html" },
  { id: "account.devices", title: "Linked devices", text: "Settings > Account > Linked Devices & Accounts lets you link another device with a QR code, switch accounts and remove devices.", source: "menu.js" },
  { id: "privacy.vera", title: "Vera and your privacy", text: "Vera sends only your current message, recent turns of that conversation and any file you attach to the AI service chosen for that request. Several outside AI providers may process requests; Vera never sends your NetChat chats unless you paste them. Vera does not see passwords. Usage limits apply per user and per feature.", source: "Vera design" }
];
fs.writeFileSync(new URL("../src/kb.json", import.meta.url), JSON.stringify({ built: new Date().toISOString(), entries: [...curated, ...entries] }, null, 1));
console.log("KB entries:", curated.length + entries.length, "(settings from source:", entries.length + ")");
