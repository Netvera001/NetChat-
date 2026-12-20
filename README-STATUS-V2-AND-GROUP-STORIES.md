# NetChat — Status v2 + Group Stories

## You must do ONE thing: publish `firestore.rules`
Group stories are protected by a new block in `firestore.rules` (search for `GROUP STORIES`).
Firebase console → Firestore → Rules → paste the file → Publish (or `firebase deploy --only firestore:rules`).
Until you publish, Status v2 works fully, and the group story bar shows a short "not available yet" note.
Nothing else in the rules was changed.

## What changed
| File | Change |
|---|---|
| `netchat-status-v2.css` (new) | The whole new Status look. Loaded last. Delete its `<link>` in index.html to get the old look back. |
| `netchat-status-ui.js` (new) | Shared view helpers (segmented rings, preview tiles, floating reactions). No Firebase code. |
| `netchat-group-stories.js` / `.css` (new) | Group stories: bar, viewer, composer, seen-by, replies. |
| `index.html` | Status header + "+" button, quick-post buttons, ring holder, composer tabs, reaction layer, close icon, new asset tags. |
| `script.js` | Feed rows (ring + preview), viewer fit/zoom, floating reaction, viewers sheet, composer tabs (about 150 lines; all Firestore/Cloudinary logic untouched). |
| `netchat-voice-status.js` | Added the animated equalizer to the voice player. |
| `firestore.rules` | Added `GROUP STORIES` block inside `match /chats/{conversationId}`. |
| `sw.js` | Cache name v33 → v34 and the new files added. |

## Status v2
* Prototype design: header with "+", cards with a segmented ring per update (grey = seen) and a preview tile of the latest update, quick buttons (Media / Text / Voice) on My status.
* Viewer: full screen. Portrait fills the screen; landscape/square sits on its own blurred copy (no black bars). Slow zoom, frosted caption, big emoji reactions that float up when tapped.
* Voice status: same design, animated equalizer while playing.
* Poster sees the view count ("Seen by N"). Tapping it opens the viewers list instantly; tapping a viewer opens a chat with them; tapping their photo opens their profile.
* Opening a contact starts at their first unseen update; a contact only moves to "Viewed" when ALL their updates are seen.

## Bugs fixed that were in the previous version
1. The viewers sheet, "add status" sheet and composer opened BEHIND the full-screen viewer (z-index), so they were invisible from the viewer.
2. The status progress bars never filled: another stylesheet (`veraai.css`) also uses the class `.v-seg` and squashed them to 0px.

## Group stories
* Open any group chat: a story bar appears under the header (+ Add, then everyone's stories; it scrolls by itself when there are many and pauses when you touch it).
* Photo / video (Cloudinary, same uploader as chat media) or text story with 4 gradient themes. Stories last 24 h.
* Stored at `chats/{groupId}/stories/{id}` (+ `views`, `reactions`). Only participants of that group can read or post. Members removed from the group lose access immediately. Groups set to "only admins can message" follow the same rule.
* Author sees "Seen by N", can tap a viewer to message them, and can delete the story. Replying to a story sends a normal message into the group chat.
