# The app for the live check (WI-5)

By decision D-17 this is the operator's project "Overdeck Chat test", not a second project in a Workspace of Overdeck. It serves machine G in the space "test" only. The app for everybody is [#7676](https://github.com/eltmon/overdeck/issues/7676). Times are UTC on 2026-12-29.

| Setting | Value | Different from WI-5 |
| --- | --- | --- |
| Format | Google Workspace add-on | no |
| Endpoint | One address for all triggers: `https://connect.overdeck.ai/i/google-chat/events`, set at about 03:01, read again after a reload | no |
| Spaces | on | no |
| Error logs | off | no |
| Visibility | Only the maker, locked by Google. Every member of a space with the app can use it | **yes:** person B cannot be named |
| Sign-in | "External", status "Testing", 0 test users | **yes:** "Internal" needs a Workspace. Google lets others sign in (F7), but overdeck.ai is invite-only |
| Redirect addresses | `https://connect.overdeck.ai/i/google-chat/callback` and the recorder's | **yes:** the second one is deleted in the clean-up |
| Rules against service account keys | none: the project has no organization | **yes:** nothing to turn on again |

- **Privacy page before the first secret:** `ok https://overdeck.ai/privacy equals ../../docs/legal/privacy.md` at 02:09:17; the secrets were set at 02:59:18.
- **After the last secret:** `health --expect live` prints four `ok` lines, exit 0. See [rollout.md](rollout.md#google-chat-switched-on).
- **Way back:** `npx wrangler secret delete GOOGLE_CHAT_CLIENT_ID` in `services/connect`.
