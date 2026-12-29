# The facts about Google Chat

Project "Overdeck Chat test" of a personal Google account (D-15 of the plan). Times are UTC, 2026-12-29.

| Fact | Result | Evidence |
| --- | --- | --- |
| F1 | As the code expects | 01:17:08, first event: `ok token (ok: signed by Google yes, key found yes, iss https://accounts.google.com, aud equal, email equal, email_verified true, expired no, iat 2 s old)` |
| F2 | As the code expects | 02:49, the maker (they said so): `ok sign-in (Google let this person in)`, `ok person-id (resourceName matches, PROFILE source matches, sub matches; people seen in Chat 2)` |
| F3 | As the code expects | Space id 11, thread id 11 characters; the longest key is 26 of 64 |
| F4 | As the code expects | In a space, 01:18:39: `threadReply true` for a mention in a thread, missing otherwise. In a direct message, 02:07: every message has a thread id; a reply has `threadReply true`, any other message has none |
| F5 | As the code expects | The writer sees "Recorded. Only you should see this." under "Only visible to you". The second person in the space does not see it |
| F6 | **Different, without harm** | 01:19:59 in the space and 02:07:01 in a direct message: answered 500. The writer saw "Overdeck Chat test not responding", visible to them only. Google did not send either again; for the second one the recorder listened until about 03:01. No fix is needed: the Worker takes a repeat once if one comes, and without one the writer sees that the message failed and can send it again |
| F7 | As the code expects, for this project | 02:53:25: `ok sign-in by the second person; id equals the one in Chat yes`. The project belongs to a personal account: audience "External", status "Testing", 0 test users. Google showed no refusal. Not tried in a Workspace project |
| F8 | No limit met | `size-4000`, `size-4097`, `size-8000`, `size-16000` and `size-31000`: HTTP 200, every byte kept |
| C1 | As the code expects | Both cards show the three lines with `<`, `&`, `>`, the line break and the two leading spaces |
| C2 | **Different, without harm** | The same request again, as a machine repeats it: `ok same-request-again (HTTP 200; the Worker says ok; same message yes)`, in a space and in a direct message. Only with another request id: `FAILED message-id-again: HTTP 400 INVALID_ARGUMENT, domain none; the Worker says refused`, where the code expects 409 `ALREADY_EXISTS`. The Worker makes both ids from the same digest, so it never sends that |
| C3 | As the code expects | 00:59, Google Chat API off: `ok post-while-api-off (HTTP 403 PERMISSION_DENIED, domain googleapis.com; the Worker says unavailable)`. 02:54:55, app removed from the space: `ok post-after-removal (HTTP 403 PERMISSION_DENIED, domain none; the Worker says gone)` |
| C4 | As the code expects | `ok reply-in-thread (HTTP 200; the Worker says ok; same thread yes)`, in a space and in a direct message |
| C5 | As the code expects | `ok change-card`, `ok change-card-to-text (HTTP 200; the Worker says ok; cards left 0)`, on a private card |
| C6 | As the code expects | Clicks on the normal and on the private card: `typed text yes, same space as the card yes` |
| C7 | As the code expects | 01:19:17: `quote yes, quoted text yes` |

## What a personal account meets

- The Chat settings page opens. It says: "Users with personal Google accounts can only create apps for personal use. Settings such as Visibility are disabled automatically." The visibility is locked to the maker's own address.
- The operator gave the consent that shows the maker's address. After that Google said "Configuration saved" and "LIVE - available to users". Name, picture and description stayed after a reload.
- A project without an organization needs no exception for the service account key: it was made without a refusal.
- 01:17:07 the app was added to a new space with one member; two "added" events came, one for the space and one for the direct message that opens with it. 01:17:09 the first mention arrived, and the forwarded and the masked body read the same as the original. The app's answer "Recorded." stood under it.
- The badge "Unverified app" is beside the app's name and in the line that says it was added. No address stands beside it.
- The badge says on hover: "Built by <maker's address>. This is an unpublished consumer created Chat app enabled for specific users. Only use unpublished apps you trust."

## The second person

A second personal account, member of the space, 02:04 to 02:06.

| Step | Result |
| --- | --- |
| A mention | Google offered the app after `@`. 02:05:12: the event came with the second person's own id of 21 digits. "Recorded." appeared, no error |
| A click on the normal card | 02:05:49: the same second id, and the typed words arrived |
| Private answer, private card, the changed private card | Not visible to the second person |
| The normal card | Visible |
| Search for the app under "New chat" | "No results" |

Read on Google's pages at that time: 0 test users, and the app's visibility holds only the maker's address, locked. So the second person was on no list. Every member of the space can use a personal account's app, and Overdeck can tell the members apart. A new member also sees the older messages of the space, but no private ones. The app's list of people had both members.

## Pictures and files (for PAN-7880)

| Message | What arrived |
| --- | --- |
| A mention with a picture | `ok file-1 (source UPLOADED_CONTENT, type image/png, media name yes, Drive file no, download as the app HTTP 206, size 10108)` |
| A mention with a PDF | `ok file-1 (source UPLOADED_CONTENT, type application/pdf, media name yes, Drive file no, download as the app HTTP 206, size 7336)` |
| A picture without a mention | Nothing |
| A mention with a file from Google Drive | Not tried. Google documents that an app cannot load it |

The app downloads with its own access (`chat.bot`). The writer gives no extra permission. The recorder read the first KiB and kept nothing of it.

## To remove at the end

- The project "Overdeck Chat test" with its service account, key, sign-in and client.
- The key file and later the client file in `~/.overdeck/tmp/pan-7721/`, and the recorded files there.
- The app in the space "Overdeck test", and the space itself.
- The relay address and the sign-in of machine G.
