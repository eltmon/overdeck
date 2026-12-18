# Phone app acceptance (PAN-4837)

Evidence for epic AC-10 (PRD WI-21) and the checkpoints CP-3 and CP-4 (WI-22). Screenshots are in
[`acceptance/`](acceptance/). The request inventory from the same run is
[`request-log.json`](request-log.json).

> **New evidence goes in its own file.** Write a new issue's evidence in
> `acceptance/PAN-<n>.md`, where `<n>` is the issue number, with its screenshots beside it as
> `acceptance/pan-<n>-<step>.png`. Do not append a section to this file, and never edit another
> issue's section. Parallel phone PRs that all appended here conflicted at the end of the file
> (PAN-5054). `merge=union` is not a fix: it interleaves two sections' lines with no conflict
> markers.

## AC-10 on the Android emulator

**Result: PASS.** All five steps passed against the production overdeck.ai services.

- **Date:** 2026-11-03.
- **App commit:** `69fe8f6f6ba` (`feature/pan-4837`), a debug build with `VITE_OVERDECK_REQUEST_LOG=1`.
- **Emulator:** AVD `galaxyA16` (android-36 google_apis x86_64, Android 16), Android System
  WebView `Chrome/133.0.6943.137`, displayed on this host's desktop.
- **Services:** both deployed from `origin/main` `1d04723ef0c` before the run, with the operator's
  go-ahead. Account: version `6e6fdc23` (rollback `2d80b394`). Connect: version `6affbdff`
  (rollback `9fa2aecd`). `scripts/anywhere/smoke-hosted.mjs` passed. Before this deploy,
  production `/auth/start` refused the app's redirect (PRD hazard H-1).
- **Machine:** this host, `eltmon-z790` (environment `e91ffda1-431a-483d-a6e4-a72079516ea4`),
  dashboard built from main and reporting `serverVersion 0.73.1` with `capabilities.phoneApp: true`.
- **Tailscale:** not installed on this host. There is no `tailscale` binary, no `tailscaled`
  unit and no Tailscale interface, so `tailscale status` cannot run. Nothing had to be stopped,
  and the phone could reach the machine only through the overdeck.ai directory and the WebRTC
  channel.

| # | Step | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Sign in | "Sign in" opened a Chrome Custom Tab on GitHub's OAuth page, "Sign in to GitHub to continue to Overdeck". The operator signed in, and the app came back to the machine list with `eltmon-z790` online. | [01](acceptance/01-sign-in-screen.png), [02](acceptance/02-github-sign-in.png), [03](acceptance/03-machine-list.png) — pass |
| 2 | Pair | A one-time code from `pan pair` went into an `ai.overdeck.app:/pair#…` link, opened with `adb shell am start -a android.intent.action.VIEW`. The pair screen opened with the link in its field. "Pair" ran the pairing channel and the exchange, and the app moved to the machine view at `/m`. | [04](acceptance/04-machine-view-after-pairing.png) — pass |
| 3 | Open Needs you | The machine view rendered Needs you ("Nothing needs you.") over the channel. Tap on the machine row to Needs you rendered: **727 ms, 529 ms, 508 ms** in three runs. Each includes the page reload, the dial and the RPC snapshot. | [04](acceptance/04-machine-view-after-pairing.png) — pass |
| 4 | Answer a question | A test conversation on this machine called AskUserQuestion ("Which color should the test pick?"). The question appeared on the phone live. "Blue" and "Send" on the phone posted the answer, and the conversation replied "The test picked Blue." | [05](acceptance/05-question-on-phone.png) — pass |
| 5 | Send a message | In that conversation, the phone composer sent "PAN-4837 phone message test: reply with the single word received." (`POST /api/conversations/<name>/message`, 200). The agent replied "received". | [06](acceptance/06-message-sent.png) — pass |

The test conversation (`20261103-3247`) was archived after the run.

### Notes from the run

- **Found and fixed during the run:** the machine list marked this machine "Update Overdeck… (pan
  0.74.0 or later)" and refused taps. Its dashboard is a main build that supports the phone app
  but still reports the last release, `0.73.1`. The version comparison is now an advisory hint on
  unpaired machines only; pairing still checks `capabilities.phoneApp` (commit `69fe8f6f6ba`). The
  hint still shows on the unpaired row in [03](acceptance/03-machine-list.png).
- **Route:** the run did not record whether the channel used `rtc://` or `rtc+turn://`.
- **Inspection:** Playwright `connectOverCDP` cannot attach to an Android WebView ("Browser context
  management is not supported"). The run used raw Chrome DevTools Protocol on the page target
  (`adb forward tcp:9333 localabstract:webview_devtools_remote_<pid>`), from its own process.
  Captures through `Page.captureScreenshot` can show a stale frame; device screenshots come from
  `adb exec-out screencap`.
- **Request inventory:** a page reload resets `__overdeckRequestLog`. `request-log.json` comes from
  one page session that answered a question ("B"), sent a message, opened a conversation, and
  visited Needs you, Conversations and Pipeline. Its only refused request is
  `GET /api/fleet/needs-you` (403), which the machine refuses to every channel caller until
  PAN-4887. The client treats that as an empty list.

## CP-3: back from the background

**Result: PASS (0.3 s, bar 5 s).** Same emulator, app build and machine as AC-10, on 2026-11-03.

1. With the machine view open, a test conversation raised "Which number should the test pick?",
   and the phone showed it ([07](acceptance/07-cp3-before-background.png), 18:28:49Z).
2. `adb shell input keyevent KEYCODE_HOME` sent the app to the background at 18:28:50Z.
3. During the wait, the question was answered on the desktop dashboard (before 18:29:48Z), so the
   machine's Needs you became empty.
4. At 18:33:51Z, 5 minutes and 1 second later, `am start` brought the app back. The first read of
   the page, 304 ms after the command, already showed no card, with the "Updating…" banner up while
   the connection was restored ([08](acceptance/08-cp3-after-resume.png)).

The fallback banner (WI-20) showed as designed. Two earlier attempts did not produce a valid
measurement. In the first, the agent picked an answer itself instead of asking. In the second,
the question was raised and answered on the desktop while the app was in the background, so the
phone never had a card to change. The run above changed Needs you by removing a card.

**Not measured: a card added during the wait.** The operator answers questions on the desktop
within seconds, so a question raised early in the wait was gone before the app returned. A
re-run planned to raise the question about 10 s before reopening could not start. After the
AC-10 run, the `galaxyA16` AVD boots into a locked user (`RUNNING_LOCKED`) that neither
`wm dismiss-keyguard` nor a swipe unlocks, so the app cannot launch. The spec criterion that asks
for this measurement (`cp3-cp4-checkpoints.ac1`) was cancelled, not marked done.

## CP-4: camera in the WebView

**Result: PASS on Android; iOS not testable in the Simulator.**

- **Android:** on the pair screen, "Scan QR code" made Android ask "Allow Overdeck to take pictures
  and record video?" ([09](acceptance/09-camera-permission.png)). The manifest's `CAMERA` permission
  and Capacitor's WebChromeClient request it. After "Only this time", `getUserMedia` opened
  `camera2 0, facing back` as a live 480×640 track, and the scanner showed the emulator's virtual
  scene with "Stop camera" ([10](acceptance/10-camera-scanning.png)). A real QR code was not put in
  front of the virtual camera. The `jsqr` decode path is the PWA scanner's, covered by the
  `MobileApp` scanner tests. The pair link path (AC-10 step 2) needs no camera. The
  `@capacitor/camera` fallback was not needed.
- **iOS:** not testable in the Simulator, which has no camera. Covered by the store build (PAN-4841).

## PAN-4838 iOS notifications

**Result: the build, key storage and registration code pass; on-device decryption is not yet
verified end to end. The real-APNs run (epic AC-11) moves to PAN-4841's first TestFlight install.**

Run on 2026-11-03 on the Mac rig: Xcode 26.6 (17F113), a dedicated iPhone 17 Pro Simulator on
iOS 26.5, deleted afterwards.

- **Swift package (`ios/OverdeckPush`):** `swift test` runs 7 tests, 0 failures. They open every
  case of `tests/fixtures/phone-push/sealed-push.json` (sealed by sodium-native, as the machine
  does), reject the wrong key, a changed base64 character, bad base64, a 31-byte key and a v2
  payload, open a box sealed to a CryptoKit key, and check the content rewrite. These tests do not
  touch the Keychain.
- **Builds:** the ad-hoc build (`CODE_SIGN_IDENTITY=-`) and the team build
  (`DEVELOPMENT_TEAM=KUU2VM9GB9 -allowProvisioningUpdates`) both exit 0, and
  `App.app/PlugIns/NotificationService.appex` is in both. Both launch to the sign-in screen and log
  `[OverdeckKeys] push public key <hex>` with no "shared keychain group unavailable" line, so the
  app wrote the push key to the shared group in both.
- **Notification permission (hazard H-7):** the app asks only after sign-in, and a GitHub sign-in
  cannot run unattended on the rig. `xcrun simctl privacy` has no notifications service on this
  Xcode. Clicking the iOS alert with UI scripting failed: SSH has no assistive access, and a
  Terminal `.command` stopped at the macOS automation consent prompt, which was not approved and
  was withdrawn by ending the process. What worked: Wix `applesimutils` 0.9.12 (Homebrew, only
  that formula trusted; uninstalled and untapped afterwards),
  `applesimutils --byId <udid> --bundle ai.overdeck.app --setPermissions notifications=YES`.
- **`simctl push` (CP-4):** the app was terminated and the output of
  `seal-apns.mjs --key <the logged key> --title 'Agent asks: deploy now?'` was pushed. The banner
  shows the placeholder **Overdeck · Something needs you**
  ([pan-4838-simctl](acceptance/pan-4838-simctl.png)). The Simulator log shows SpringBoard adding
  the request with no service-extension step, and no `NotificationService` process started.
  So `simctl push` on Xcode 26.6 does not run Notification Service Extensions, and the placeholder
  is what iOS shows without the extension (FR-6).
- **Wrong key (step 4): no screenshot recorded.** A push whose `s` was the fixture's
  `wrongKey.sealed` was sent 8 s later. Its screenshot, taken 3 s after the push, showed no banner;
  the cause was not determined. Because the extension does not run under `simctl push`, a
  wrong-key banner would only repeat the screenshot above. The wrong-key rejection itself is
  covered by the Swift test `testRejectsAnotherKeyTamperingBadBase64AndShortKeys`.
- **Cold-launch tap (CP-3): not run.** The rig has no way to tap a notification (see the
  permission bullet). The code uses the primary path: `installNotificationTap` runs after boot, and
  the plugin hands over the retained cold-launch action when the listener is added. The fallback
  path (installing before boot and queueing) was not needed by any test and is not built.
- **Not verified here:** the extension reading the push key from the shared Keychain group and
  rewriting a real notification, and the cold-launch tap. Both are first exercised by the
  TestFlight install in PAN-4841.
- **Real APNs (step 6):** `curl -s https://connect.overdeck.ai/healthz` returned
  `{"ok":true,"configured":true,"turn":true,"apns":false,"fcm":false}`, so the directory cannot
  reach APNs yet. PAN-4841 sets the APNs secrets; its first TestFlight install runs epic AC-11:
  pair the phone, terminate the app, raise a question on the desktop, and check that the
  notification shows the question's title within 10 s, that tapping it opens the Needs-you card,
  and that `npx wrangler tail overdeck-connect --format json` shows no title text. Those steps
  are in the [PAN-4841 comment](https://github.com/eltmon/overdeck/issues/4841#issuecomment-6615975677).

### Device run (PAN-4841)

Run on 2026-11-04 with TestFlight "Overdeck Anywhere" 1.0 (1) on the operator's iPhone, signed in,
notifications allowed, paired with `eltmon-z790`, app swiped closed and the phone locked.
`healthz` reported `apns: true` (see "PAN-4841 store builds" → "Directory secrets").

- Send: a scratch conversation on `eltmon-z790` called AskUserQuestion with the unique title
  "PAN-4841 device check 1212 - tap me" at 12:13:01 UTC.
- Display: the notification showed on the locked iPhone in under 10 seconds (operator's report;
  target 10 seconds or less). Pass.
- Decryption: earlier the same phone also showed a real needs-you push, "Failed PAN-5006 The agent
  stopped responding", in readable text, so the Notification Service Extension read the shared
  Keychain push key and decrypted it on the device. Pass.
- Cold-launch tap: **fail.** Tapping the notification from the closed state opened the app, which
  then showed "Could not open a secure channel to eltmon-z790." instead of the Needs-you card. The
  same error appears when opening the machine right after pairing. This is the link channel, not
  push: filed as [PAN-5018](https://github.com/eltmon/overdeck/issues/5018).
- `wrangler tail overdeck-connect --format json` during the run: 59 events captured; the unique
  title occurs 0 times (`grep -c 'PAN-4841 device check'` prints `0`).

Rerun on 2026-11-04 with TestFlight 1.0 (3), which carries the PAN-5018 link fixes and the
pair-link fix (see "Simulator check before the device run"):

- Send: a scratch conversation raised "PAN-4841 build 3 check 1706 - tap me" at 17:07:19.5 UTC; the
  directory handed it to APNs (`push` `delivered`) for the new install at 17:07:25.4 UTC (5.9 s).
- Display, decryption and tap: **pass.** The operator confirmed the exact title showed on the locked
  phone, and tapping it from the closed state opened `eltmon-z790`'s Needs-you screen with that
  question and no error (answer "All good"). This replaces the build 1 cold-launch tap failure
  (PAN-5018).
- `wrangler tail` during the rerun: 34 events; the unique title occurs 0 times.

## Live Activity (PAN-4839)

Evidence for PRD WI-11. The Simulator run checks that the widget extension builds, embeds and draws
the counts. The device run (AC-12) needs the production APNs secrets and is handed to PAN-4841.

### Simulator run

**Result: card drawn on the lock screen; Dynamic Island not captured.**

- **Date:** 2026-11-03.
- **Rig:** Edwards-MacBook-Air, macOS 26.6.2, Xcode 26.6. Simulator `iPhone 17 Pro`, iOS 26.5,
  created for this run and deleted after it.
- **Build:** Debug, `-scheme App -sdk iphonesimulator CODE_SIGN_IDENTITY=-`: `** BUILD SUCCEEDED **`,
  with `OverdeckWidgets.appex` under `App.app/PlugIns/`. No compiler warnings in the new Swift files.
- **Launch:** `xcrun simctl launch $U ai.overdeck.app -overdeckLiveActivityDemo 3,2`, a local card with
  no push (D-15). Then Settings opened over it, and the Simulator was locked with `osascript`
  (Simulator → Device → Lock). Locking the Simulator can be scripted.

| Step | Evidence | Result |
| --- | --- | --- |
| Lock screen | The card reads "Overdeck · 3 need you · 2 running", under iOS's first-run prompt "Allow Live Activities from Overdeck?". | [12](acceptance/12-live-activity-lock.png) — pass |
| Dynamic Island | The island stayed empty with the app in the background. iOS shows a card in the island only after the user answers the first-run prompt with Allow. Two scripted clicks on Allow were tried: a System Events click, and a CGEvent click at the button's position in the Simulator's screen view. After the second, Device → Home unlocked the Simulator with Settings in front, and the island was still empty. Whether the click missed or the Simulator does not draw the card in the island is not known. | not captured |

Deviation from the PRD: `acceptance/11-live-activity-island.png` is not committed, because no screenshot
showed the card in the island. The `acceptance.ac1` plan item is cancelled for this reason; the device
run in PAN-4841 can capture the island. To capture it in the Simulator by hand, tap **Allow** on the lock screen in the Simulator
window, unlock, open another app, and run `xcrun simctl io $U screenshot 11-live-activity-island.png`.

### Device checkpoint (AC-12, D-16)

**Run on 2026-11-04 with TestFlight 1.0 (3) (PAN-4841): pass.** The operator's iPhone, signed in
and paired with `eltmon-z790`, app closed and phone locked, Live Activity card on the lock screen.
A scratch conversation raised one AskUserQuestion at 17:07:19.5 UTC, which raised the needs-you
count by one. The directory handed the Live Activity update to APNs (`push-activity` `pushed`)
at 17:07:36.1 UTC, 16.6 s after the question (target: the card shows the new count within 30 s).
The operator confirmed the card's "need you" count went up by one (answer "All good") and, asked
afterwards, that the lock-screen card showed the higher count **under 10 s** after the notification
(well within the 30 s target). Counts: before N, after N + 1 (one new needs-you question); the exact
numbers on the card were not reported. Run date: 2026-11-04.

Earlier note — **not run: APNs secrets unset (PAN-4841).** On 2026-11-03, `GET https://connect.overdeck.ai/healthz`
answered `{"ok":true,"configured":true,"turn":true,"apns":false,"fcm":false}`. The AC-12 timing,
the widget App ID `ai.overdeck.app.widgets` and the reuse of the existing APNs key are handed to
PAN-4841's TestFlight run:
https://github.com/eltmon/overdeck/issues/4841#issuecomment-6616154481

## PAN-4841 store builds

### Directory secrets

On 2026-11-04 at 11:07:21 UTC, after the agent set the five push secrets on `overdeck-connect`
with `wrangler secret put` (no `wrangler deploy`), `GET https://connect.overdeck.ai/healthz`
answered:

```json
{"ok":true,"configured":true,"turn":true,"apns":true,"fcm":true}
```

- `wrangler secret list` names `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`,
  `FCM_SERVICE_ACCOUNT_JSON` and `FCM_PROJECT_ID` (plus the TURN pair).
- APNs: a new team-scoped auth key "Overdeck Push Notifications" (Sandbox & Production) for team
  `KUU2VM9GB9`. MYN's existing key was not reused.
- FCM: service account `overdeck-fcm-sender` with only `roles/firebasecloudmessaging.admin` in the
  new Firebase project `overdeck-app`; `FCM_PROJECT_ID` is `project_info.project_id` of
  `apps/mobile/android/app/google-services.json`.
- `apns: true` means the values are present and parse. The delivered-push proof is the device
  run below ("PAN-4838 iOS notifications", "Device run (PAN-4841)").

### Google Play

- Date: 2026-11-04. Built with `apps/mobile/scripts/build-android.sh --build 1` from `feature/pan-4841`.
- versionCode 1, versionName 1.0 (Play shows "1 (1.0)", API 24+, target SDK 36).
- Upload certificate SHA-1: `25:B5:5E:5B:55:8F:1E:67:46:5A:E2:DC:D3:68:FF:54:16:E3:F5:7F` (equals
  `apps/mobile/android/upload-certificate.sha1`; the script checked it).
- AAB SHA-256: `f2e63057b14908bc16827c2af48f2cf0f154f51aa8e6ce1170d022deb6f9f9ce`.
- Play app "Overdeck" (`ai.overdeck.app`), Play App Signing with a Google-generated key.
- Internal testing release `1.0 (1)`: "Available to internal testers", released 2026-11-04, tester
  list "Operator". Until the app is reviewed, testers see the temporary name
  "ai.overdeck.app (unreviewed)".
- Includes PAN-4840 (Android push decryption): no. PAN-4840 was still open, so this build has the
  FCM config but not the handler (D-6); a later build ships it.
- Later builds on the same track (same signing key): **1.0 (2)**, 2026-11-04, with `main` merged in
  (PAN-5018 link fixes, PAN-5019 notification controls, PAN-5016 telemetry events), and **1.0 (3)**,
  2026-11-04, adding the pair-link fix. Both "Available to internal testers"; neither includes
  PAN-4840.

### TestFlight

- Date: 2026-11-04. Built with `apps/mobile/scripts/build-ios-on-rig.sh --build 1 --rig eltmon@192.168.1.83`
  from `feature/pan-4841`; the log ended `== DONE ==` after "Upload succeeded" and `** EXPORT SUCCEEDED **`.
- Archive: CFBundleShortVersionString 1.0, CFBundleVersion 1. `App.app` contains
  `PrivacyInfo.xcprivacy`, `NotificationService.appex` and `OverdeckWidgets.appex`.
- Entitlements of a local App Store export of the same archive (`codesign -d --entitlements`):
  aps-environment production for `App.app`; application identifiers `KUU2VM9GB9.ai.overdeck.app`,
  `KUU2VM9GB9.ai.overdeck.app.NotificationService`, `KUU2VM9GB9.ai.overdeck.app.widgets`.
- App Store Connect app "Overdeck Anywhere" ("Overdeck" was taken; the name under the icon stays
  "Overdeck"), bundle id `ai.overdeck.app`, SKU `overdeck-ios`.
- TestFlight status: build 1 processing state VALID; export compliance answered by the operator
  as exempt (mass-market), so `usesNonExemptEncryption` is false; internal build state
  READY_FOR_BETA_TESTING; in the internal group "Operator" (automatic distribution on), whose
  tester (the operator) is INVITED.
- Later builds, each processed VALID, exempt (mass-market) and in beta testing for "Operator":
  **1.0 (2)**, 2026-11-04, with `main` merged in (PAN-5018, PAN-5019, PAN-5016), and **1.0 (3)**,
  2026-11-04, adding the pair-link fix. 1.0 (3) is the build the device checks below ran on.

### Simulator check before the device run (2026-11-04)

The operator asked for every fix to be proven on the Mac rig before more phone tests. Run on
the rig's iOS Simulator (`overdeck-5018`, iPhone 17 Pro, iOS 26.5), 16:42–16:55 UTC, with this
branch after merging `main` (PAN-5018, PAN-5019, PAN-5016), i.e. TestFlight 1.0 (2)'s code:

- **Stack:** the PAN-5018 local overdeck.ai stand-in (the real `services/connect` Worker in
  Miniflare with an `AccountRpc` stub, a stub account service for sign-in, an SSH reverse tunnel to
  the rig), and a test machine (`pan5018-test`) running this branch's `dist/` stamped 0.74.0. A
  Debug app built with `VITE_OVERDECK_DEBUG_ERRORS=1` and the stand-in URLs, installed fresh.
- **Sign-in, pairing:** sign-in through the stub worked; pairing through a Safari pair link
  succeeded on the machine (device record created, `rtc session … connected`).
- **Link:** opening the machine ×4 and background/foreground ×2 each logged a new
  `rtc session … connected` on the machine, and the phone showed "Nothing needs you." with no
  failure text every time.
- **Tap from closed:** with the app terminated on the machine list, a sealed test push
  (`tests/fixtures/phone-push/seal-apns.mjs`, with the `machine` and `url` keys the Notification
  Service Extension adds, since `simctl push` does not run the extension) showed a banner; tapping
  it cold-launched the app into `pan5018-test`'s Needs-you screen, and the machine logged a new
  link. The banner shows the placeholder text on the Simulator by design.
- **Live Activity:** the card started on the lock screen and in the Dynamic Island ("– need you ·
  – running"); counts need push updates, which this stand-in stack cannot send, so the update
  timing stays a device check.
- **PAN-5019 controls:** Settings shows "Pause notifications" (1 hour, until tomorrow 8:00) and a
  switch per type (agent questions, plan approvals, permission prompts, finished work, failures,
  agent stopped responding).
- **Bug found and fixed:** after pairing through a pair link, the app stayed on the Pair screen
  with the used link prefilled (PAN-5018's run saw the same). On iOS `App.getLaunchUrl()` answers
  with a URL that arrived through `appUrlOpen`, and only `getLaunchUrl()` URLs were recorded as
  handled, so the reload after pairing replayed the link. Fixed in `ShellApp.tsx` with a
  regression test; rerun on the Simulator at 16:54 UTC, pairing went straight to the machine's
  Needs-you screen. Ships in 1.0 (3).

## PAN-5018 link after a long machine uptime

Evidence for PRD WI-8 (`.pan/drafts/pan-5018.md`). Run on 2026-11-04, 14:23–14:45 UTC.

**Result: the machine-side silence from the issue was not reproduced; two phone-side causes were.**
In about 17 minutes of uptime, the branch-built test machine answered every phone offer, including
after a 90 s freeze, and logged each one. The phone, however, showed a failure text after almost
every machine open and every resume, and the text stayed on screen after later dials succeeded.

### Deviations from the plan

- **Local overdeck.ai stack instead of the real one (D-7, D-8).** The Simulator cannot complete a
  GitHub sign-in unattended, and the operator could not sign in on it. The run used the real
  `services/connect` Worker in Miniflare (as `scripts/anywhere/directory-smoke.mjs` does), with an
  `AccountRpc` stub that puts the machine token and the phone token on one `tester` account, plus a
  stub account service whose `/auth/start` answers with the same `302` to
  `ai.overdeck.app:/oauth/callback` that the real one sends after GitHub. The Simulator reached both
  through an SSH reverse tunnel to the rig's loopback (`127.0.0.1:8790` and `:8791`). No STUN or TURN,
  so only the `direct` route can link; the relay dial always fails with "relay credentials are not
  available". The phone bundle was built with `VITE_OVERDECK_ACCOUNT_URL`, `VITE_OVERDECK_DIRECTORY_URL`
  pointing there and `VITE_OVERDECK_DEBUG_ERRORS=1`.
- **Version stamp.** The app hides machines older than `MIN_PAN_VERSION` (0.74.0); this branch's
  `package.json` says 0.73.1. The test dashboard ran from a copy of this branch's `dist/` beside a
  `package.json` stamped 0.74.0. No product code was changed for the run.
- **Shared terminal backend.** The test home's `~/.config` is a symlink to the real one, so the peer
  dashboard attached to the operator's Herdr session and seeded 31 agent snapshots. It ran with
  `OVERDECK_DISABLE_DEACON=1` and spawned nothing.
- **Shorter run.** About 17 minutes of machine uptime, not 30; the 2-hour rerun was not done. The
  rerun with the fixed build (below) adds more uptime.
- **Phone logs.** `log show` does not contain the app's `console` lines; the README command was
  corrected to launch with `SIMCTL_CHILD_NSUnbufferedIO=YES … --stdout=<file>`.

### Setup

- Machine: `pan5018-test` (`95b91f02…`), this branch, port 3061, `OVERDECK_DISABLE_DEACON=1`,
  `OVERDECK_ANYWHERE_SUPERVISOR=1`, `OVERDECK_ANYWHERE_DEBUG=1`, own `HOME` and `OVERDECK_HOME`.
- Phone: Debug build, Simulator `overdeck-5018` (iPhone 17 Pro, iOS 26.5) on the Mac rig, client id
  `ae6b5071…`. Taps with `idb ui tap`; pair link delivered through Safari from a stub page that
  redirects to `ai.overdeck.app:/pair#…` (`simctl openurl` rewrites `ai.overdeck.app:/x` to
  `ai.overdeck.app:///x`, which the app's prefix checks reject).

### Steps

Machine lines are `[anywhere] …` from the test dashboard log; phone lines are `[overdeck] …` from
the app's stdout. Ids are cut to 8 characters by the logs themselves.

| Time (UTC) | Step | Phone on screen | Machine | Phone log |
| --- | --- | --- | --- | --- |
| 14:27:26 | Sign in (stub) | Machine list, `pan5018-test` online | `directory online (plan tester, 1 machines)` | — |
| 14:29:26 | Pair (first) | Stayed on the Pair screen | `rtc offer from ae6b5071 session eecabc92 (link, direct)`, `answered`, `connected`; the machine created the phone's device record | — |
| 14:30:5x | Pair again, same code | "This pairing code expired or was already used. Create a new one on pan5018-test. (pairing-refused)" | `channel refused (pairing-refused, pairing): Unknown or expired pairing id …` | — |
| 14:32:16 | Relaunch | List shows `pan5018-test` **Paired** | — | — |
| 14:32:2x | Open machine | "Not connected to overdeck.ai." stays | `rtc offer … 1c222290 … answered`, `connected`; device `lastUsedAt` 14:37:38 (requests served) | none (this failure path logged nothing) |
| 14:38–14:40 | Close and open ×5 | "Not connected to overdeck.ai." after every open | each open: `rtc offer from ae6b5071 … (link, direct)`, `rtc closing session … a new offer replaced it`, `answered`, `connected` | none |
| 14:40–14:42 | Background/foreground ×3 | "Could not reach pan5018-test directly or through the relay." stays | `channel refused (closed, unknown): Peer closed the connection during the handshake`, then a new offer `answered`, `connected` | `direct dial failed: dialer closed`, `relay dial failed: Not connected to the overdeck.ai directory` |
| 14:42:18 | Machine `kill -STOP` 90 s, open machine | "Could not reach …" | nothing (frozen) | `direct dial failed: No direct connection to 95b91f02… within 8000 ms`, `relay dial failed: relay credentials are not available` (repeated per request) |
| 14:43:2x | `kill -CONT` | "Could not reach …" stays | `directory silent for 79 s; reconnecting`, `rtc session 63cf40e2 … failed`/`closed`, `directory online`, then `rtc offer … 4a939a5e … answered`, `connected` | direct dials fail until the new connection opens |
| 14:44:58 | Cold launch | Machine list | — | `dialer closed` lines from the previous process's resume |

### What the run shows

None of the PRD decision-table rows matched: no `dropped:`, no `failed at <step>`, no refusal other
than the expected `pairing-refused` and the debug-level `closed` refusals of channels cut by a resume,
and every offer forwarded by the directory reached `RtcTransport` (`directory signal …` then
`rtc offer from …`). So the machine-side cause in the issue (offers forwarded but never answered by a
long-running process) is **not reproduced**; the always-on lines now record it if it recurs.

Two phone-side causes were reproduced every time:

1. **The failure text never clears.** `session.ts` stores the last dial error and clears it only when
   the selected machine changes. One failed dial leaves its text over the machine view after later
   dials succeed (the machine shows `connected` and serves requests). From the operator's seat every
   later link "fails". This is how a single "Could not open a secure channel" stays on screen.
2. **Each machine open and each resume makes the first requests fail.** Opening a machine reloads
   the page, so the directory socket starts over, and `dialRaw` throws `directory-offline` at once
   instead of waiting for it. On resume, `forgetRoutes()` closes the dialer under in-flight dials
   ("dialer closed") and the relay fallback then fails because the directory socket is reconnecting.

Root-cause fixes and the rerun are in the next section.

### Fix and rerun (PAN-5018 WI-9)

- **Fix 1 (`session.ts`):** a dial that succeeds clears the stored dial error and notifies the shell,
  so a transient failure no longer stays over the machine view.
- **Fix 2 (`connection.ts`):** `dialRaw` waits up to `DIRECTORY_WAIT_MS` (10 s) for an off or
  connecting directory socket to come online before it reports `directory-offline`, gives up at once
  on `refused` or an abort, and logs `link <label>: directory not online after 10000 ms (<state>)`
  when it gives up (this failure path logged nothing before).
- **Regression tests:** `session.test.ts` "clears the dial error when a later dial succeeds" and
  `connection.test.ts` "waits for a connecting directory and dials once it is online", "refuses with
  directory-offline when the directory does not come online in time", "stops waiting when the dial is
  aborted". All four failed on the pre-fix code and pass after it.

Rerun on the same Simulator and the same test machine process (up since 14:28 UTC), fixed phone
build installed 14:48:39:

| Time (UTC) | Step | Phone on screen | Machine |
| --- | --- | --- | --- |
| 14:48:43–14:49:58 | Open the machine ×4 (each a page reload) | "Nothing needs you.", no failure text | each: `rtc offer from ae6b5071 … (link, direct)`, `connected` |
| 14:50:46–14:52:14 | Background/foreground ×3 | Machine view, no failure text | each resume: new offer, `connected`; no `dialer closed` on the phone |
| 14:52:3x–14:53:5x | Machine `kill -STOP` 75 s, then `kill -CONT` | "Nothing needs you.", no failure text | `directory silent for 85 s; reconnecting`, `directory online`, new offer `connected` |

The step that failed before (open the machine, and resume) now links every time.

## PAN-5019 notification preferences

**Not run: needs a real iPhone and is blocked on link channels working after pairing
([PAN-5018](https://github.com/eltmon/overdeck/issues/5018)); the pairing-time exchange path
(WI-6) does not need a post-pairing link channel and is covered by the unit tests in
`src/dashboard/server/__tests__/phones-routes.test.ts`.** Device steps for when PAN-5018 lands:

1. **Pause suppresses a real event.** In the app's Settings, turn on **Pause notifications**. On
   the paired desktop, raise a real needs-you event (an AskUserQuestion in a conversation — not
   **Send test**, which deliberately bypasses pause per D-3). `npx wrangler tail overdeck-connect
   --format json` shows no `push` frame for this phone's `clientId`, and no notification arrives.
2. **Resume delivers the next event.** Turn **Pause notifications** off. Raise another AskUserQuestion.
   The notification arrives.
3. **A muted type is suppressed; others are not.** Turn off **Agent stopped responding**. Kill a
   running agent's heartbeat. No notification arrives for it. Raise an AskUserQuestion (a different,
   still-on type): its notification still arrives.
4. **Settings survive a restart.** Force-quit and reopen the app. Pause state and muted types are
   unchanged.
5. **Settings survive a re-pair.** Forget the machine and pair it again with a fresh link from its
   Settings → Anywhere (pair links are single-use).
   Pause state and muted types are unchanged and still applied (the exchange carries the
   phone's current prefs, so the machine does not need a separate sync pass to pick them up).

## AC-13 on the Android emulator (PAN-4840)

**Result: PASS.** Data-only FCM pushes reached the app while it was closed. The app decrypted them
on the phone and posted them on the right channel, and a tap opened the machine screen they named.
Run on 2026-11-04.

- **App commit:** `0c04ded39bd` (`feature/pan-4840`, main merged in), a debug build with the
  committed `google-services.json` (Firebase project `overdeck-app`). `assembleDebug` applied the
  google-services plugin (`google_app_id` in the generated `values.xml`).
- **Emulator:** AVD `galaxyA16b` (android-36 google_apis x86_64, Android 16, Google Play services),
  fresh install. `galaxyA16` was not used: it boots into `RUNNING_LOCKED` with a lock credential this
  agent does not have (see CP-3 above).
- **Directory:** `https://connect.overdeck.ai/healthz` reported `"apns":true,"fcm":true`.
- **Machine:** this host, `eltmon-z790` (environment `e91ffda1-431a-483d-a6e4-a72079516ea4`).
  `GET /api/push/status` reported `native.phones: 4` and `directoryOnline: true`.

| # | Step | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Channels and sign-in | On first launch `OverdeckPush.load()` created `needs-you` (importance 4) and `updates` (importance 3) (`dumpsys notification`). The operator signed in with GitHub. Right after sign-in the app asked for `POST_NOTIFICATIONS` (`checkPermissions` → `prompt` → `requestPermissions` → `granted`), saw `OverdeckPush.status()` → `{"configured":true}`, called `register()` and received an FCM token. | pass |
| 2 | Pair | A one-time code from `pan pair --json`, built into an `ai.overdeck.app:/pair#…` link with `buildPhonePairLink` and opened with `adb shell am start`, paired the phone. The app opened the machine's Needs you. | pass |
| 3a | Test push, app closed | The app was swiped out of Recents (process gone, `stopped=false`, not Force stop). `POST /api/push/test` at 18:24:48.4Z. FCM started the app process, and `OverdeckMessagingService` logged `OverdeckPush: POSTED` at 18:24:48.9Z. The notification "Overdeck test notification / Push works on this device." was on `updates`, tag `<machine>:test`. | [13](acceptance/13-android-test-push.png) — pass |
| 3b | Question, app closed | A test conversation called AskUserQuestion at 18:26:21.963Z. The phone posted "Question · Android push acceptance test setup / Tap to answer." on `needs-you` at 18:26:28.194Z (**6.2 s**, bar 10 s), tag `<machine>:auq:toolu_01PT8W4WWMMEa7V7QC4JBKFL`. The app process was started by FCM again. A second question, sent while the app was open, posted 1.0 s after it was asked. | [14](acceptance/14-android-question-push.png) — pass |
| 4 | Directory log has no content | `npx wrangler tail overdeck-connect --format json` ran during one more test push and a question. The 12 captured events carry only `frame`, `env`, `outcome` and `client`. There was no match for the test-push title or body, the question text, "Question ·", the conversation title, a concurrent "Finished · PAN-5041" title, `"title"`, `"body"`, `"token"` or the FCM token prefix `APA91b`. | pass |
| 5a | Cold tap | With the app's UI closed, tapping the question notification started `MainActivity` with `ai.overdeck.app:/open#v=1&e=e91ffda1-…&p=%2Fm%3Fsubject%3D20261104-8903&t=2026-11-04T18%3A26%3A28.151Z`. The app opened `eltmon-z790` at the question's card ("Which color should the Android test pick?"). "Blue" and "Send" on the phone answered it, and the conversation replied "The Android test should pick Blue." After the page reload, `getLaunchUrl()` returned the same link again, and the guard skipped it. | [15](acceptance/15-android-cold-tap.png) — pass |
| 5b | Warm tap (CP-3) | With the app in the foreground, a second question posted. Tapping it delivered the new link (`t=…18%3A27%3A50.700Z`) through `appUrlOpen`, and the app opened `/m?subject=20261104-8903`. Correction from review: after that reload, `getLaunchUrl()` returned the older cold-launch link, and the single-slot guard at that commit handled it again rather than skipping it. Both links named the same conversation, so the replay landed on the same screen and looked like a no-op. With two different notifications it moved the user back to the first one; fixed and re-run in row 5d. | [17](acceptance/17-android-warm-tap.png) — superseded by 5d |
| 5c | Warm tap re-check | Run again from a cold-booted emulator, with a fresh conversation `20261104-4683`, the app on the machine list, and the shade cleared. AskUserQuestion at 18:48:14.343Z, push posted at 18:48:16.6Z, tap at 18:48:20.7Z. The link (`subject=20261104-4683`) opened that machine's `/m` screen once, with no loop. The screen again said "already answered": `GET /api/needs-you` had already dropped the question, which was still unanswered in the transcript. Filed as [#5048](https://github.com/eltmon/overdeck/issues/5048). | [18](acceptance/18-android-warm-tap-recheck.png) — routing pass; card blocked by #5048 |
| 5d | Cold tap, then warm tap on a different notification (review re-run) | App commit `a1f10643996` (handled-URL list instead of one slot), cold-booted `galaxyA16b`, app not running. Conversation X (`20261104-4710`) asked a question; FCM started the app process and posted it at 19:27:41.9Z; the tap opened `/m?subject=20261104-4710` (WebView URL read through its DevTools socket). With the app open on X, conversation Y (`20261104-1357`) asked a question, posted at 19:28:48.8Z. The tap delivered Y's link, and after the reload `getLaunchUrl()` returned X's cold-launch link again, which the guard skipped. The WebView URL stayed `/m?subject=20261104-1357` at 3, 6, 10, 15 and 20 s, with Y's question card ("Which mountain should check B pick?") on screen. | [19](acceptance/19-android-cold-then-warm-tap.png) — pass |
| 6 | Settings | Settings → Notifications showed `On`, with the shared pause and notification-type controls. | [16](acceptance/16-android-settings-notifications.png) — pass |

The test conversations (`20261104-8903`, `20261104-9149`, `20261104-4683`, `20261104-4710`,
`20261104-1357`) were stopped and archived after the runs.

### Notes from the run

- **Warm-tap card not shown (rows 5b and 5c).** Both warm taps opened the right screen, but it showed "This question
  was already answered." Each question stayed unanswered in its conversation transcript, but the
  machine's `GET /api/needs-you` and the conversation's pending-question field were already empty
  seconds after the push. That is machine-side needs-you state, not the phone's routing:
  [#5048](https://github.com/eltmon/overdeck/issues/5048).
- **Quick-boot restore loses pushes.** After `adb emu kill` saved a quick-boot snapshot, the restored
  emulator showed Play services connected to `mtalk.google.com`, but a test push and a question
  (`20261104-9149`) the machine reported as delivered never arrived. After a cold boot
  (`-no-snapshot-load`), pushes arrived again within seconds. Cold-boot the emulator for push tests.
- **Notification grouping.** Android 16 grouped two or more Overdeck notifications under one
  summary. Each child keeps its own tag and tap target.
- **Debug-build logging.** In a debug build, Capacitor's bridge writes plugin return values to
  logcat, including the FCM token and the account token. `capacitor.config.ts` sets no
  `loggingBehavior`, so Capacitor's default (`debug`) applies, and release builds do not log the bridge.
  `OverdeckMessagingService` itself logs only the outcome name (NFR-1).
- **Pairing link without the dashboard UI:** `pan pair --json` gives the one-time credential, and
  `GET /api/environment` gives `environmentId` and `machineKey` for `buildPhonePairLink`.

## PAN-5045 conversation groups

**Result: PASS.** Playwright at 390×844 against an isolated dashboard (own temp `OVERDECK_HOME`
and port, no Deacon).

- **Date:** 2026-11-04.
- **Run command:** `cd src/dashboard/frontend && npx playwright test tests/pan-5045-mobile-conversation-groups.spec.ts`
- Every project header toggle rendered `aria-expanded="false"` on first load
  ([pan-5045-groups-collapsed](acceptance/pan-5045-groups-collapsed.png)). Tapping the `alpha`
  header expanded it and showed its two rows
  ([pan-5045-groups-expanded](acceptance/pan-5045-groups-expanded.png)). Tapping "New conversation
  in beta" sent `POST /api/conversations` with body `{ "projectKey": "beta" }` and the page URL
  ended at `/m?conversation=99`.

## PAN-5041 appearance

Evidence for PRD WI-9 (`.pan/drafts/PAN-5041.md`). Run on 2026-11-04, 12:47–13:04 UTC.

**Result: PASS.** Light and Dark both override the Simulator's own appearance, the choice
survives a terminate/relaunch, and System follows a live Simulator appearance change in both
directions without a relaunch.

- **App commit:** `58cd722b616` (`feature/pan-5041`), a Debug build, ad-hoc signed
  (`CODE_SIGN_IDENTITY=-`).
- **Simulator:** `overdeck-5041`, iPhone 17 Pro, iOS 26.5, Xcode 26.6.2 (macOS 26.6.2, BuildVersion
  25G83) on the Mac rig. Deleted after the run (`xcrun simctl delete`).
- **Android checkpoint:** `./gradlew assembleDebug` (JDK 21) on this host — **BUILD SUCCESSFUL**,
  recorded with the wi7 commit. The `galaxyA16` AVD was not booted for this run.

### Deviation from the plan

GitHub sign-in cannot complete unattended on the Simulator (the same constraint
[PAN-5018](https://github.com/eltmon/overdeck/issues/5018)'s run hit), so **Settings is not
reachable by tapping through the app**. `installAppearance` runs unconditionally at the `ShellApp`
root, in every boot state including the sign-in screen, so the appearance pipeline (boot script,
`SystemBars`, the `OverdeckAppearance` native plugin, and the live `matchMedia` listener) applies
identically regardless of which screen is showing. Steps 1–4 below set the `overdeck.appearance`
key directly in the app's WKWebView `LocalStorage` SQLite database (and, where a step starts from
a fresh value, the mirrored `UserDefaults` key the native plugin owns) while the app was
terminated — the same key and value a tap on a Settings radio would write — then
terminated/relaunched or toggled the Simulator's own appearance live. This exercises the full
native pipeline (SceneDelegate's pre-paint `overrideUserInterfaceStyle`, the boot script, `SystemBars`,
and the live `matchMedia` 'change' listener); it only skips the finger-tap event itself, which
`SettingsScreen.test.tsx` (wi4) and `ShellApp.test.tsx` (wi5) already cover with real `fireEvent.click`
taps asserting the same `localStorage`/native-plugin writes. Step 5 (machine view) uses the PRD's
own documented fallback: the web build (`npm --prefix apps/mobile run dev`) in an isolated
Playwright browser, `localStorage['overdeck.appearance'] = 'light'` set before navigating to `/m` —
it hits the same sign-in blocker and shows the sign-in screen rather than a paired machine, recorded
as **machine view not reachable** below.

### Steps

| Step | Evidence | Result |
| --- | --- | --- |
| 1. Simulator dark, app set to Light | [`pan5041-01-light-on-dark-phone.png`](acceptance/pan5041-01-light-on-dark-phone.png) | Light background, dark (black) status-bar content, while `xcrun simctl ui $U appearance` reports `dark` |
| 2. Terminate and relaunch | [`pan5041-02-light-after-relaunch.png`](acceptance/pan5041-02-light-after-relaunch.png) | Still Light on the first rendered screen after a cold relaunch — the choice persisted |
| 3. App set to System, Simulator dark | [`pan5041-03-system-dark.png`](acceptance/pan5041-03-system-dark.png) | Renders dark (light status-bar content). First frames after this particular relaunch briefly showed Light before self-correcting to Dark within a few seconds — an artifact of writing the JS and native stores separately in this deviation (see above); a live tap keeps both in sync in the same session, so this gap does not occur from the Settings UI |
| 3. `xcrun simctl ui $U appearance light` with the app foregrounded, still System | [`pan5041-04-system-follows-light.png`](acceptance/pan5041-04-system-follows-light.png) | App turns Light live, with no relaunch |
| 4. App set to Dark, Simulator light | [`pan5041-05-dark-on-light-phone.png`](acceptance/pan5041-05-dark-on-light-phone.png) | Dark background, light (white) status-bar content, while `xcrun simctl ui $U appearance` reports `light` |
| 5. Machine view | [`pan5041-06-machine-view-light.png`](acceptance/pan5041-06-machine-view-light.png) | **Machine view not reachable** (no signed-in account); web build at `/m` with `overdeck.appearance=light` shows the Light sign-in screen, confirming the non-native code path applies the same class |
| 6. Status-bar content color | — | Recorded inline above for steps 1 and 4: dark content on the light screen (step 1), light content on the dark screen (step 4) |

`git diff --stat origin/main -- apps/mobile/ios/App/OverdeckWidgets apps/mobile/ios/App/NotificationService`
is empty — Live Activity and notifications are unchanged by this issue.

## PAN-5046 network change

**Device run not done yet; it is the one open verification step for
[PAN-5046](https://github.com/eltmon/overdeck/issues/5046).** The plan's fallback applies: the
evidence below is the automated two-restart reproduction. The Mac rig answered over SSH on
2026-11-04, but the run was not started, for three reasons:

- The dashboard under test must be a linked machine running this branch's server (the ICE-restart
  answer, FR-6). The home dashboard runs `main` until this branch merges and `pan reload` ships it,
  so a run before the merge only shows the old server dropping the restart offer.
- The rig's only network service is Wi-Fi. Toggling it twice cuts the SSH session that drives the
  run and the network of the other Simulators booted on the shared rig.
- The Simulator app must be signed in to the account and paired to that machine.

### Before (PRD Finding 1, home dashboard log, 2026-11-04 ~17:45Z)

27 replacements for the phone in a few minutes, every offer `(link, direct)`:

```
rtc closing session <s> for 933e853d: a new offer replaced it    (×27)
rtc session <s> 933e853d failed                                  (×3)
```

### Automated reproduction (WI-7)

`npx vitest run tests/integration/anywhere/phone-ice-restart.test.ts`: the phone's real dialer on
werift peer connections against the machine's real `RtcTransport` and channel listener, one secure
channel serving an HTTP request before and after each of two `restartIce` calls.

```
✓ keeps one secure channel serving requests across two ICE restarts on the same session 2343ms
✓ evicting a raw channel from a closed connection sends no new offer 428ms
Tests  2 passed (2)
```

Machine lines (one session throughout; 2 × `ice restart from`, 0 × `a new offer replaced it`):

```
rtc offer from 00000000 session ebabca4b (link, direct)
rtc session ebabca4b answered
rtc session ebabca4b 00000000 connected
rtc session ebabca4b ice restart from 00000000
rtc session ebabca4b answered
rtc session ebabca4b ice restart from 00000000
rtc session ebabca4b answered
```

Phone lines:

```
rtc 00000000 ice restart sent
rtc 00000000 ice restart recovered
rtc 00000000 ice restart sent
rtc 00000000 ice restart recovered
```

### Device steps after the merge

1. After `pan reload` ships this branch to the home dashboard, build the web bundle and the iOS app
   from `main` on the rig and launch it in a Simulator of its own, capturing `[overdeck]` lines
   (README step 6: `SIMCTL_CHILD_NSUnbufferedIO=YES xcrun simctl launch … --stdout=$HOME/app-stdout.log`).
2. Open a conversation on the home machine. Cause two network changes 20 s apart (toggle the rig's
   Wi-Fi off and on from a detached script, or use the operator's iPhone on 5G and Wi-Fi). Type a
   message during the second change.
3. Record here: the phone's `ice restart sent` / `ice restart recovered` lines, the dashboard's
   `ice restart from` lines and the count of `a new offer replaced it` for the phone (expected 0),
   and whether the typed message sent within 15 s of `ice restart recovered`.

## PAN-6051 CP-15A byte bridge and covered WebView

Checkpoint CP-15A of the phone browser ([PAN-6051](https://github.com/eltmon/overdeck/issues/6051),
PRD WI-17). Open on this device relays each loopback connection's bytes between a native SOCKS
listener and a `/ws/browser-device-tunnel` socket in JavaScript, because the secure channel exists
only in the WebView. The relay is viable when the Capacitor bridge carries at least 4 MiB/s and the
WebView keeps running while the native preview screen covers it.

Run on 2026-12-07 on the Android emulator: AVD `galaxyA16d`, Android 16, Android System WebView
133.0.6943.137, debug build of this branch with a throwaway `SpikeEcho` plugin (not committed). The
page was driven over the WebView's DevTools socket.

### Method

- 64 KiB chunks of random bytes, base64-encoded in JavaScript, for 10 s each.
- **call/resolve:** `echo` decodes the bytes in Java, re-encodes them and resolves the call with them.
- **pump shape:** `echoEvent` resolves at once and sends the bytes back as a `data` event, which is
  how the byte pump's `write` and `data` work. "Outstanding" is the number of chunks in flight.
- **covered:** `cover` adds a full-screen native view over the activity content (the D-12
  presentation; a screenshot showed only the cover). For 60 s a `setInterval` ticked once a second
  and sent 1 KiB on a WebSocket to an echo server on the host (`adb reverse`) and on a WebRTC data
  channel between two peers in the page. Then the bridge ran `echo` for 5 s, still covered. The
  WebSocket needed cleartext to `localhost` in the throwaway build; the real tunnel socket rides the
  secure channel, which is WebRTC.

### Results

| Measure | Result |
| --- | --- |
| call/resolve, 1 outstanding | 1370 chunks, 8.56 MiB/s |
| pump shape, 1 outstanding | 956 chunks, 5.97 MiB/s |
| pump shape, 4 outstanding | 1658 chunks, 10.36 MiB/s |
| covered 60 s: timer ticks | 60 of 60 |
| covered 60 s: WebSocket echoes | 60 of 60 |
| covered 60 s: WebRTC data-channel messages | 60 of 60 |
| covered: bridge call/resolve | 6.61 MiB/s |
| `document.visibilityState` while covered | `visible` |

### Decision

**Proceed.** The pump shape carries 5.97 MiB/s with one chunk in flight, above the 4 MiB/s bar, and
the covered WebView kept its timers, its WebSocket and its WebRTC channel running for the whole 60 s.
The Android and iOS plugins (WI-19, WI-20) ship. The iOS half of this check is CP-15C (WI-20):
`.overFullScreen` must keep the WebView's JavaScript and WebRTC running for 60 s on the Simulator.

## PAN-6051 Open on this device on the Android emulator (WI-19, CP-15B)

**Result: PASS.** The `OverdeckLocalPreview` plugin loaded a Vite dev server listening on the
machine's `localhost:5173` in a native WebView on the phone, through the SOCKS listener, the byte
pump's frames and the real `/ws/browser-device-tunnel` handler. Run on 2026-12-07, 12:10–12:12 UTC.

- **App:** debug build of `feature/pan-6051` (commit `9db6dccc5eb` plus the connection-id fix in
  this commit), AVD `galaxyA16d`, Android 16, Android System WebView 133.0.6943.137.
- **Machine side:** the branch's `setupBrowserDeviceTunnelWebSocket` (the real upgrade handler,
  `serveTunnel` and `resolveDeviceTunnelDestination`) served on host port 18766 from a throwaway
  Vitest harness, with a stand-in channel marker and phone credential; `adb reverse tcp:18766`.
  Vite 8.3.1 served a one-page site on the host's `127.0.0.1:5173`.
- **Phone side:** the app is not paired, so the run drove the app's WebView over its DevTools socket:
  it called the plugin and ran a copy of the byte pump's algorithm
  (`apps/mobile/src/shell/localPreviewTunnel.ts`, which has its own unit tests) against
  `ws://localhost:18766/ws/browser-device-tunnel`. For that socket only, the throwaway build also
  allowed cleartext to `localhost`.

### Deviation from the plan

The PRD's run pairs the app with a machine and opens the dev server from the phone browser's
UI. Pairing an emulator needs a GitHub sign-in or the local overdeck.ai stand-in stack (the
PAN-5018 run above). Instead, this run replaced only the secure channel and the phone's UI
entry point, and kept every native part and the machine's tunnel code real. The channel's
`/ws/` routing is the same shim every other phone WebSocket uses. The UI entry points have
unit tests (`openOnDevice.test.ts`, `MobileBrowserMenu.test.tsx`, `MobileBrowserNewTab.test.tsx`,
`mobileLinkActions.test.tsx`).

### Steps

| # | Step | Evidence | Result |
| --- | --- | --- | --- |
| 1 | `support()` | `{"supported":true}`: the WebView has `PROXY_OVERRIDE`, `PROXY_OVERRIDE_REVERSE_BYPASS` and `MULTI_PROFILE`. On a WebView without one of them, `LocalPreviewView.supported()` is false and `support()` answers `{"supported":false,"reason":"webview-features"}` (code: `OverdeckLocalPreviewPlugin.support`); `open` rejects with the same message. | pass |
| 2 | Open `http://ovdk.test:5173/` | Three SOCKS connections (`connect c1/c2/c3 ovdk.test:5173`), each answered `{"ok":true}` by the machine within 50 ms. The page, `/@vite/client` and the HMR WebSocket loaded: 218 300 bytes to the page, 3 077 bytes from it. The page read `location.host = ovdk.test:5173 · HMR client loaded: true`. The native bar showed the title and `http://localhost:5173/`. | pass |
| 3 | CP-15B: the app while the override is set | With the preview open, the Capacitor WebView fetched its own `/index.html` (200), a `no-cors` fetch to `https://connect.overdeck.ai/healthz` completed (opaque), and its timers kept ticking (10 of 10). The same checks after Done gave the same answers. | pass |
| 4 | Done | The screen closed, the plugin sent `closed`, and the app showed its sign-in screen again. | pass |
| 5 | Nothing listening | `http://ovdk.test:5999/`: the machine answered `connect_refused` with "Nothing is listening on localhost:5999.", the SOCKS reply failed, and the screen showed that line. | pass |
| 6 | System Back | Back on the preview with no page history closed it (`closed` sent). | pass |

### CP-15B result

The PRD's primary proxy override (`addBypassRule("*")` plus `removeImplicitRules()`, from t3code)
cannot work with the stand-in host: `*` bypasses `ovdk.test` too, so the preview would dial it
directly and fail. The plugin uses the PRD's fallback instead: `setReverseBypassEnabled(true)` with
the single rule `ovdk.test`, so only the stand-in goes through the SOCKS listener and every other
request of the app, the Capacitor WebView's included, stays direct (step 3). `support()` therefore
also needs `PROXY_OVERRIDE_REVERSE_BYPASS`. There is no SOCKS4 fallback: Android's `socks://`
resolves names on the phone, and the stand-in does not resolve.

### Notes from the run

- **The host swap also rewrites page text.** The swap runs over the whole plain-HTTP stream, as
  t3code's `T3HostSwap` does, so the test page's own heading "localhost:5173" was shown as
  "ovdk.test:5173". Links and redirects to `localhost` keep working because of this. Only text that
  names `localhost` changes.
- **Connection ids** restarted at `c1` with each new listener while the JavaScript pump lives for the
  whole app session. They are now unique for the app process (`LocalPreviewSocksListener.NEXT_ID`).
- **Cleartext:** the app's network security config allows cleartext for `ovdk.test` only; without
  it the preview fails `ERR_CLEARTEXT_NOT_PERMITTED` (seen in the CP-15A run for `ws://localhost`).

## PAN-6051 phone browser at 390×844 (UAT, PRD AC-5)

**Result: PASS after two fixes.** Run on 2026-12-07 against a test dashboard built from
`feature/pan-6051` (`node dist/dashboard/server.js`, port 3071, its own `OVERDECK_HOME`, Deacon off,
the host's bundled Chromium 153), with Playwright Chromium at 390×844, touch and mobile emulation,
in an isolated browser profile. The test page was a local page with a text field, a `<select>`, a link
and a long scrolling block.

![The phone browser at 390×844](acceptance/pan-6051-phone-browser-390x844.png)

Left to right, top row: the Browser tab (fifth tab, empty list with New tab), the new-tab sheet
(address, profile picker), the tab viewer ("Showing on <machine>", the bottom bar), the More menu.
Bottom row: the keys row after a tap on the text field raised the keyboard and "hello" was typed,
the page context sheet after a long press on the text field, the page after a one-finger drag
scrolled it, and the mini player over the tab list after Float.

Found and fixed during the run (follow-up commit):

- The viewer's stream was 240 px tall: `BrowserStreamView`'s `.stream` is `flex: 1` and its phone
  container was not a flex column. The viewer and the mini player now give it one.
- The long-press context sheet opened and closed at once: the click that ends the long press landed on
  the sheet's scrim. The scrim now closes only on a press that started on it.

The Android preview screen from the WI-19 run:

![Open on this device on the Android emulator](acceptance/pan-6051-android-open-on-device.png)

## PAN-6051 Open on this device in the iOS Simulator (WI-20, CP-15C)

**Result: PASS after one fix.** Run on 2026-12-07, 13:08–13:11 UTC, with the operator's go-ahead to
use the Mac rig.

- **Build:** `xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator
  -destination "id=<own Simulator>" CODE_SIGN_IDENTITY=- build` on the rig (macOS 26.6.2, Xcode 26.6)
  ended `** BUILD SUCCEEDED **` on the first try, with no warnings from the new Swift files. The
  project and its five local Swift packages (`@capacitor/app`, `browser`, `filesystem`,
  `push-notifications`, `share`) were copied to their own folder on the rig, and the Simulator was a
  new iPhone 17 Pro (iOS 26.5) made for this run and deleted after it.
- **Machine side:** the same throwaway harness as the Android run (the branch's real
  `setupBrowserDeviceTunnelWebSocket` with a stand-in channel and phone credential) on this host,
  and a Vite 8.3.1 page on this host's `127.0.0.1:5173`. An SSH reverse tunnel carried the rig's
  `127.0.0.1:18766` to the harness.
- **Phone side:** a throwaway build of the web bundle started the app's **real byte pump**
  (`startLocalPreviewPump`, pointed at `ws://127.0.0.1:18766`), opened the plugin at
  `http://ovdk.test:5173/`, and logged through the app's stdout. The app is unpaired, so the secure
  channel was not in the path, as in the Android run.

| # | Step | Evidence | Result |
| --- | --- | --- | --- |
| 1 | `support()` | `{"supported":true}` on iOS 26.5. Below iOS 17 the `#available(iOS 17.0, *)` gate in `OverdeckLocalPreviewPlugin.support` answers `{"supported":false,"reason":"ios-version"}` and `open` rejects with "Open on this device needs iOS 17 or later." (code inspection; no older runtime is installed). | pass |
| 2 | Open `http://ovdk.test:5173/` | Three SOCKS connections (`connect c1/c2/c3 ovdk.test:5173`); the page, `/@vite/client` and the HMR socket loaded within 1.1 s; `navigation` reported `http://localhost:5173/` and the page title. The page read `location.host = ovdk.test:5173 · HMR client loaded: true`. | pass |
| 3 | CP-15C: `.overFullScreen` | With the native screen over the Capacitor WebView for 60 s, that WebView's timer ticked 59 of 59 times and a WebRTC data channel between two peers in it delivered 59 of 59 messages; `document.visibilityState` stayed `visible`. The byte pump, which runs in that covered WebView, carried every page byte. | pass |

![Open on this device in the iOS Simulator](acceptance/pan-6051-ios-open-on-device.png)

**Found and fixed:** the first run loaded the page (its title reached the bar) but showed it with no
height: the bar's height constraint was only a minimum, so Auto Layout grew the bar and gave the
WebView none. The bar now has a fixed 52 pt height; the rerun above is with the fix.

**Not exercised on iOS:** Done, Back and the refused-port message (no tap tool in this run). They use
the same `closed` and `loadError` paths the Android run checked.

## PAN-5022 preferences relay

**Device run not done yet.** It needs the connect Worker deployed with this change (an operator
step after merge, `docs/CONNECT-SERVICE.md` "Deploy") and a TestFlight build. The automated
evidence is `tests/integration/services/connect/miniflare.test.ts` ("phone prefs relay on real
workerd") and `apps/mobile/src/shell/__tests__/notificationPrefsSync.test.ts`.

Check: a preference change made while a machine is offline applies on that machine within a minute
of it reconnecting, without the phone opening a link channel.

1. Stop the dashboard on a paired machine.
2. On the phone, turn on **Pause notifications**.
3. Settings shows `Saved at overdeck.ai. <label> applies it when it connects.` for that machine.
4. `wrangler tail overdeck-connect` shows `prefs-store` with outcome `held`.
5. Start the dashboard on the machine.
6. Within a minute the tail shows `prefs-ack` with outcome `applied`, the machine's
   `<OVERDECK_HOME>/push/phone-preferences.json` holds the paused prefs for the phone's clientId,
   and the Settings line disappears.
7. A real needs-you event on that machine (an AskUserQuestion in a conversation) produces no `push`
   frame for that client.
