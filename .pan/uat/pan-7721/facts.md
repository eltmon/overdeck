# The facts about Google Chat

Project "Overdeck Chat test" of a personal Google account (D-15 of the plan). Times are UTC, 2026-12-29.

| Fact | Result | Evidence |
| --- | --- | --- |
| F1 | As the code expects | 01:17:08, first event: `ok token (ok: signed by Google yes, key found yes, iss https://accounts.google.com, aud equal, email equal, email_verified true, expired no, iat 2 s old)` |
| F3 | As the code expects | Space id 11, thread id 11 characters; the longest key is 26 of 64 |
| F4, in a space | As the code expects | 01:18:39: `threadReply true` for a mention in a thread, missing otherwise. A direct message is still open |
| F5 | Works, writer's side | 01:19:35: "Recorded. Only you should see this." under Google's line "Only visible to you". The second person's look is open |
| F6 | No repeat seen | 01:19:59: answered 500. The writer saw "Overdeck Chat test not responding", visible to them only. Google did not send it again before the recorder's restart at 01:23:50. Its documentation says that it might |
| F8 | No limit met | `size-4000`, `size-4097`, `size-8000`, `size-16000` and `size-31000`: HTTP 200, every byte kept |
| C1 | As the code expects | Both cards show the three lines with `<`, `&`, `>`, the line break and the two leading spaces |
| C2 | **Different** | `FAILED message-id-again: HTTP 400 INVALID_ARGUMENT, domain none; the Worker says refused`. The code expects 409 `ALREADY_EXISTS`. This was the same message id with another request id |
| C3, first half | As the code expects | 00:59, Google Chat API off: `ok post-while-api-off (HTTP 403 PERMISSION_DENIED, domain googleapis.com; the Worker says unavailable)` |
| C4, in a space | As the code expects | `ok reply-in-thread (HTTP 200; the Worker says ok; same thread yes)` |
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
