# The facts about Google Chat

Project "Overdeck Chat test" of a personal Google account (D-15 of the plan). Times are UTC, 2026-12-29.

| Fact | Result | Evidence |
| --- | --- | --- |
| F1 | As the code expects | 01:17:08, first event: `ok token (ok: signed by Google yes, key found yes, iss https://accounts.google.com, aud equal, email equal, email_verified true, expired no, iat 2 s old)` |
| C3, first half | As the code expects | 00:59, Google Chat API off: `ok post-while-api-off (HTTP 403 PERMISSION_DENIED, domain googleapis.com; the Worker says unavailable)` |

## What a personal account meets

- The Chat settings page opens. It says: "Users with personal Google accounts can only create apps for personal use. Settings such as Visibility are disabled automatically." The visibility is locked to the maker's own address.
- The operator gave the consent that shows the maker's address. After that Google said "Configuration saved" and "LIVE - available to users". Name, picture and description stayed after a reload.
- A project without an organization needs no exception for the service account key: it was made without a refusal.
- 01:17:07 the app was added to a new space with one member; two "added" events came, one for the space and one for the direct message that opens with it. 01:17:09 the first mention arrived, and the forwarded and the masked body read the same as the original. The app's answer "Recorded." stood under it.
- The badge "Unverified app" is beside the app's name and in the line that says it was added. No address stands beside it.

## To remove at the end

- The project "Overdeck Chat test" with its service account, key, sign-in and client.
- The key file and later the client file in `~/.overdeck/tmp/pan-7721/`, and the recorded files there.
- The app in the space "Overdeck test", and the space itself.
- The relay address and the sign-in of machine G.
