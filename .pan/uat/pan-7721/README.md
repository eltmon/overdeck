# Evidence of PAN-7721: Google Chat with the real service

**Google Chat works with the real service, from the first mention to a reviewed pull request, in a space and in a direct message.** It was tried on 2026-12-29 with one test machine and in one test space. It is switched off again at overdeck.ai and not public. The runbook is [docs/GOOGLE-CHAT-LIVE-CHECK.md](../../../docs/GOOGLE-CHAT-LIVE-CHECK.md).

## Different from the plan

- **A personal Google account instead of a Workspace of Overdeck** (decisions D-15 and D-17). The app is visible to its maker only, the sign-in is "External" and not "Internal", and there are no rules against service account keys.
- **Not possible with a personal account:** a second person cannot open a direct message with the app, so the refusal there was not seen. In the space it was.
- **Not tried:** a request by an allowed second person ([#7881](https://github.com/eltmon/overdeck/issues/7881) comes first), a permission request (Allow, Deny), and several questions on one card.
- **One defect:** each start of an issue also says "Your message did not arrive.", which is false ([#7877](https://github.com/eltmon/overdeck/issues/7877)).

## Files

| File | What it proves |
| --- | --- |
| [rollout.md](rollout.md) | Every deploy and switch with the operator's yes, the versions and the checks |
| [visit.md](visit.md) | What the operator did |
| [facts.md](facts.md) | The facts F1 to F8 and C1 to C7, measured with Google |
| [production-app.md](production-app.md) | The app's settings |
| [live-check.md](live-check.md) | The live check with the time of each step |

## Found on the way

- [#7877](https://github.com/eltmon/overdeck/issues/7877): the false line after a start
- [#7895](https://github.com/eltmon/overdeck/issues/7895): one click to allow the people of a space
- [#7905](https://github.com/eltmon/overdeck/issues/7905): the closed card does not say what was answered
- [#7907](https://github.com/eltmon/overdeck/issues/7907): a second dashboard writes agent files into the main home

## Clean-up

| What | State |
| --- | --- |
| Google Chat at overdeck.ai | off since 03:38:18 UTC: `GOOGLE_CHAT_CLIENT_ID` deleted, the other three values kept |
| The connection and its stored rows | gone, every count is 0 |
| Recorder and test machine G | stopped. The public address is given back, G is signed out of overdeck.ai and removed from the account |
| The recorder's redirect address in the Google client | deleted, one address is left |
| Folder with the key and the client file | deleted |
| Test project at Google with app, client and key | **kept** for the operator's own use later |
| Person B's account | **kept**: it is the operator's own second account |
| Machine G's home and the test repository with its open pull requests | kept |
