# The facts about Google Chat

Project "Overdeck Chat test" of a personal Google account (D-15 of the plan). Times are UTC, 2026-12-29.

| Fact | Result | Evidence |
| --- | --- | --- |
| C3, first half | As the code expects | 00:59, Google Chat API off: `ok post-while-api-off (HTTP 403 PERMISSION_DENIED, domain googleapis.com; the Worker says unavailable)` |

## What a personal account meets

- The Chat settings page opens. It says: "Users with personal Google accounts can only create apps for personal use. Settings such as Visibility are disabled automatically." The visibility is locked to the maker's own address.
- The operator gave the consent that shows the maker's address. After that Google said "Configuration saved" and "LIVE - available to users". Name, picture and description stayed after a reload.
- A project without an organization needs no exception for the service account key: it was made without a refusal.

## To remove at the end

- The project "Overdeck Chat test" with its service account, key, sign-in and client.
- The key file and later the client file in `~/.overdeck/tmp/pan-7721/`, and the recorded files there.
- The app in the space "Overdeck test", and the space itself.
- The relay address and the sign-in of machine G.
