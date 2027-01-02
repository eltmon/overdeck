# Overdeck phone app (`apps/mobile`)

The native iOS and Android app for Overdeck Anywhere. It is a Capacitor 8 wrapper around the
dashboard's phone screens (`/m`, `src/dashboard/frontend/src/components/mobile/`). It reaches
machines through the overdeck.ai directory and an end-to-end encrypted channel, not through
Tailscale. Bundle id `ai.overdeck.app`, display name "Overdeck".

Design: [PAN-4837 PRD](../../.pan/drafts/PAN-4837.md) (this app) and the epic
[PAN-4823 PRD](../../.pan/drafts/pan-4823.md). User documentation:
[The Overdeck app](../../configuration/phone-app.mdx).

## Layout

| Path | What lives there |
| --- | --- |
| `src/main.tsx` | Entry. Sets `__OVERDECK_NATIVE__`, installs the channel shims, then loads the shell (D-3). |
| `src/shell/` | The app's own screens and logic: sign-in (`signIn.ts`), the directory and dial policy (`directory.ts`, `connection.ts`, `relayMeter.ts`), pairing (`pairing.ts`), the machine list, pair, settings, removed-machine and machine views, sign-out, the account page link (`accountPage.ts`, PAN-5892), the foreground resume path (`lifecycle.ts`), the System/Light/Dark appearance controller (`appearance.ts`, PAN-5041), the phone capabilities the shared `/m` screens use (`phoneCapabilities.ts`: machine label, Open on this device, share sheet, system browser; PAN-6051) and the Open on this device byte pump (`localPreviewTunnel.ts`, PAN-6051). The appearance store itself lives in `src/dashboard/frontend/src/lib/appearance.ts`, shared with the `/m` web shell (PAN-5208); `src/shell/appearance.ts` re-exports it and keeps the native side effects. |
| `src/native/` | The `OverdeckKeys` plugin bridge (`keys.ts`), its `localStorage` stand-in for a desktop browser (`keys-web.ts`), push registration (`push.ts`), the `OverdeckLiveActivity` bridge (`liveActivity.ts`, PAN-4839), the `OverdeckAppearance` bridge (`appearance.ts`, PAN-5041), and the `OverdeckLocalPreview` bridge (`localPreview.ts`, PAN-6051). |
| `android/` | The Capacitor Android project. App code is in `app/src/main/java/ai/overdeck/app/` (`OverdeckKeysPlugin`, `SecureStore`, `OverdeckAppearancePlugin`, and the push path: `OverdeckMessagingService`, `PushHandler`, `PushNotice`, `PushNotifier`, `SealedBox`, `OverdeckPushPlugin`) and Open on this device (`OverdeckLocalPreviewPlugin`, `LocalPreviewSocksListener`, `LocalPreviewView`; `res/xml/network_security_config.xml` allows plain HTTP to the stand-in host `ovdk.test` only; PAN-6051). |
| `ios/` | The Capacitor iOS project (Swift Package Manager). App code is in `ios/App/App/` (`OverdeckKeysPlugin.swift`, `OverdeckLiveActivityPlugin.swift`, `OverdeckAppearancePlugin.swift`, `MainViewController.swift`, `App.entitlements`) and Open on this device (`OverdeckLocalPreviewPlugin.swift`, `LocalPreviewSocksListener.swift`, `LocalPreviewViewController.swift`; an App Transport Security exception for `ovdk.test` in `Info.plist`; PAN-6051). |
| `ios/OverdeckPush/` | A local Swift package used by the app and the extension: it opens the sealed push payload (swift-sodium), rewrites the notification content, holds the Keychain code (`KeychainStore`, `PushKeys`), and mirrors and applies the phone's notification preferences (`NotificationPrefsStore`, `NotificationFilter`; PAN-6649). Tests: `swift test` on the rig. |
| `ios/App/NotificationService/` | The Notification Service Extension (`ai.overdeck.app.NotificationService`). It decrypts each needs-you notification before iOS shows it. When `OverdeckNotificationFiltering` is true (a build with Apple's filtering entitlement), it drops notifications this phone paused or muted; off in current builds (PAN-6649). |
| `ios/App/Shared/` | `OverdeckActivityAttributes.swift`: the Live Activity's two counts, compiled into both the app and the widget extension (PAN-4839). |
| `ios/App/OverdeckWidgets/` | The widget extension (`ai.overdeck.app.widgets`) that draws the Live Activity on the lock screen and in the Dynamic Island. `ios/scripts/add-widgets-target.rb` adds it to `App.xcodeproj` (already done; run it again only to repair the target). |

The app imports the dashboard frontend by relative path. `vite.config.ts` dedupes React and
React Query, maps `@overdeck/contracts` and `@overdeck/timelapse` (its browser core) to their
source, and gives the channel browser stand-ins for `events` and `sodium-native`. The frontend's
`public/` folder is shared, so the stylesheet's fonts load inside the WebView.

## Build

```bash
bun install                                    # from the repo root
npm --prefix apps/mobile run build             # web bundle into apps/mobile/dist
npm --prefix apps/mobile run cap:sync -- android
npm --prefix apps/mobile run cap:sync -- ios
```

Use the package script for Capacitor commands. `npx cap` cannot find the workspace's Capacitor CLI
in bun's isolated layout ("could not determine executable to run"). `apps/mobile/node_modules/.bin/cap`
also works.

## Run on the Android emulator

Gradle 8.14 needs JDK 21. The default `java` on this host is 25, which it does not support.

```bash
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME=$HOME/Android/Sdk
DISPLAY=:1 $ANDROID_HOME/emulator/emulator -avd galaxyA16 &
adb wait-for-device
adb shell cmd connectivity airplane-mode disable   # the galaxyA16 AVD boots in airplane mode
cd apps/mobile/android && ./gradlew installDebug
```

To inspect the WebView, find the app's process id and forward its DevTools socket:
`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`. Then attach with Playwright
`chromium.connectOverCDP('http://127.0.0.1:9222')` in its own browser instance.

To open a pair link without the camera, run
`adb shell am start -a android.intent.action.VIEW -d '<pair link>' ai.overdeck.app`.

## Run in the iOS Simulator

The iOS project is built on the Mac build rig (`ssh -i ~/.ssh/gauntlet_air eltmon@<rig-ip>`; the
address comes from DHCP). The rig needs no bun or Node.

1. On this host, build and sync: `npm --prefix apps/mobile run build` and
   `npm --prefix apps/mobile run cap:sync -- ios`.
2. Copy the project, and the local Swift packages that `ios/App/CapApp-SPM/Package.swift` names, with
   `rsync -aL` (it dereferences bun's symlinks). The packages are under the repository root's bun
   store, for example `node_modules/.bun/@capacitor+app@8.1.2/node_modules/@capacitor/app`; since
   PAN-6051 they include `@capacitor/filesystem` and `@capacitor/share`. Copy each one
   to the same path under `~/overdeck-mobile/` on the rig, beside `~/overdeck-mobile/apps/mobile/ios/`.
   The whole `apps/mobile/ios/` folder includes `ios/OverdeckPush/`. Also copy
   `tests/fixtures/phone-push/` to `~/overdeck-mobile/tests/fixtures/phone-push/`; the Swift tests
   read it.
3. On the rig, create a Simulator for this work. Do not use `booted`, because other work may
   have Simulators booted. Then build with ad-hoc signing:

   ```bash
   U=$(xcrun simctl create overdeck-app 'iPhone 17 Pro'); xcrun simctl boot $U
   cd ~/overdeck-mobile/apps/mobile
   xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
     -destination "id=$U" -derivedDataPath ~/overdeck-mobile/DerivedData CODE_SIGN_IDENTITY=- build
   xcrun simctl install $U ~/overdeck-mobile/DerivedData/Build/Products/Debug-iphonesimulator/App.app
   xcrun simctl launch $U ai.overdeck.app
   ```

   Do not build with `CODE_SIGNING_ALLOWED=NO`. That build has no Keychain entitlement, so every
   `OverdeckKeys` call fails with OSStatus -34018 (`errSecMissingEntitlement`).

   For a build signed with a team, which the shared Keychain group needs on a device, add
   `DEVELOPMENT_TEAM=<team> -allowProvisioningUpdates` instead of `CODE_SIGN_IDENTITY=-`. A Debug
   build logs its push public key. Read it with
   `xcrun simctl spawn $U log show --last 2m --predicate 'eventMessage CONTAINS "OverdeckKeys"'`.

   To see the Live Activity without signing in, launch a Debug build with
   `xcrun simctl launch $U ai.overdeck.app -overdeckLiveActivityDemo 3,2`: it starts a local card with
   those counts, and iOS asks once whether to allow Live Activities from Overdeck. Release builds
   ignore the argument.
4. Run the Swift package tests with `cd ~/overdeck-mobile/apps/mobile/ios/OverdeckPush && swift test`.
   This also runs `NotificationFilterTests` against `tests/fixtures/phone-push/filter-cases.json`
   (PAN-6649).
5. To deliver a test notification, seal one to the logged key on this host:
   `node tests/fixtures/phone-push/seal-apns.mjs --key <hex> --title 'Agent asks: deploy now?' --body 'Test' [--tap-keys] > push.apns`.
   Copy it to the rig, then run `xcrun simctl push $U ai.overdeck.app push.apns`. The app asks for
   notification permission only after sign-in. Xcode 26.6 has no `simctl privacy` service for
   notifications. Also, `simctl push` on Xcode 26.6 does not run the Notification Service
   Extension, so the banner shows the placeholder. Decryption is checked by `swift test` and on a
   device (`ACCEPTANCE.md`, "PAN-4838 iOS notifications"). To tap a notification from closed
   against a signed-in phone, see "Test against a local overdeck.ai in the iOS Simulator" below,
   which needs `--tap-keys`.
6. To read the app's link diagnostics (failed dials and secure opens, PAN-5018), launch it with its
   output in a file: `SIMCTL_CHILD_NSUnbufferedIO=YES xcrun simctl launch --terminate-running-process
   --stdout=$HOME/app-stdout.log $U ai.overdeck.app`, then `grep '\[overdeck\]' ~/app-stdout.log`.
   Capacitor prints the WebView's `console` lines (`⚡️  [warn] - [overdeck] link …`) to stdout, not to
   the unified log, so `log show` does not have them. Without `NSUnbufferedIO` the file stays empty
   until the buffer fills. Each launch truncates the file. The dialer's own lines (PAN-5046) carry
   the machine id and session cut to 8 characters: `rtc <id> disconnected; ice restart in 2000 ms`,
   `rtc <id> ice restart sent`, `rtc <id> ice restart recovered`,
   `rtc <id> ice restart timed out; closing`, and `rtc <id> closing session <session>: <reason>` for
   every peer connection it closes.
7. When you are done, run `xcrun simctl delete $U`.

`ios/scripts/add-widgets-target.rb` needs the `xcodeproj` gem 1.28 or later
(`gem install --user-install xcodeproj`): older versions cannot read the project's local Swift
package reference. It is idempotent and prints "already present" when nothing is missing.

## Test against a local overdeck.ai in the iOS Simulator

The Simulator's system browser cannot complete a GitHub sign-in, so a plain `Run in the iOS
Simulator` build can never sign in or pair. `scripts/anywhere/phone-sim-*` (PAN-5043) replaces
overdeck.ai with a local stand-in: the real `services/connect` directory Worker, running in
Miniflare, plus stub account routes that answer the phone's sign-in with a fixed `stub` code. Only
the `direct` route can link a phone to the test machine — the stand-in sets no STUN or TURN, so a
relay request always answers "relay credentials are not available".

**One-time:** `bun install`, `npm run build` (the test machine runs this branch's `dist/`), and the
operator's OK to use the Mac build rig.

**The run**, each step a command on this host unless noted:

1. Start the stand-in stack and the isolated test machine, each in its own terminal:

   ```bash
   node scripts/anywhere/phone-sim-stack.mjs
   node scripts/anywhere/phone-sim-machine.mjs [--fresh]
   ```
2. Confirm the stand-in answers like overdeck.ai:

   ```bash
   node scripts/anywhere/phone-sim-check.mjs
   ```
3. Open the reverse tunnel, then build and install on the rig:

   ```bash
   scripts/anywhere/phone-sim-rig.sh tunnel --rig <user@host>
   scripts/anywhere/phone-sim-rig.sh sim --rig <user@host>
   scripts/anywhere/phone-sim-rig.sh build --rig <user@host>
   scripts/anywhere/phone-sim-rig.sh sim --rig <user@host>
   scripts/anywhere/phone-sim-rig.sh launch --rig <user@host>
   ```
4. Sign in: tap **Sign in** (the stub returns the app straight to its callback), then tap
   **Allow** on the notification prompt:

   ```bash
   scripts/anywhere/phone-sim-step.sh signin ui tap <x> <y>
   scripts/anywhere/phone-sim-step.sh allow-notifications ui tap <x> <y>
   ```
5. Pair: open `/pair` on the rig, then tap Safari's **Open** and the app's **Pair**:

   ```bash
   scripts/anywhere/phone-sim-rig.sh pair --rig <user@host>
   scripts/anywhere/phone-sim-step.sh open-in-app ui tap <x> <y>
   scripts/anywhere/phone-sim-step.sh confirm-pair ui tap <x> <y>
   ```
6. Open the paired machine from the machine list, then background and foreground the app once:

   ```bash
   scripts/anywhere/phone-sim-step.sh open-machine ui tap <x> <y>
   scripts/anywhere/phone-sim-step.sh background rig "xcrun simctl launch \$U com.apple.Preferences"
   scripts/anywhere/phone-sim-step.sh foreground rig "xcrun simctl launch \$U ai.overdeck.app"
   ```
7. Tap from closed: seal and copy a push with the extension's keys, then — from the machine list —
   terminate, push and tap the banner as one SSH round trip, because a second one can miss it:

   ```bash
   scripts/anywhere/phone-sim-rig.sh push --rig <user@host>
   scripts/anywhere/phone-sim-step.sh tap-from-closed rig \
     "xcrun simctl terminate \$U ai.overdeck.app; sleep 1; xcrun simctl push \$U ai.overdeck.app ~/overdeck-phone-sim/push.apns; sleep 1.5; idb ui tap --udid \$U 201 70"
   ```

   The coordinates above are the ones the PAN-5018/PAN-4841 runs used on an iPhone 17 Pro;
   `idb ui describe-all --udid $U` on the rig lists the current ones.

**Evidence** lands under `.tmp/phone-sim/`: `steps.md` and `steps/<NN>-<name>.png` (one per step
above), `machine.log`, `stack.log` and `worker.log` on the host, and the phone's own stdout/stderr
on the rig (`~/overdeck-phone-sim/app-stdout.log`, `app-stderr.log`). Copy what a run needs into
`acceptance/PAN-<n>.md` for that issue; do not add sections to `ACCEPTANCE.md`.

**Traps:**

- Use `127.0.0.1`, never `localhost`: the Simulator's `localhost` does not always reach the host
  through the reverse tunnel.
- `xcrun simctl openurl` rewrites `ai.overdeck.app:/x` to `ai.overdeck.app:///x`, so a pair link
  goes through Safari (which asks to open the app) and `GET /pair`, never `openurl` directly.
- `simctl push` does not run the iOS Notification Service Extension, so a sealed push needs
  `--tap-keys` to carry `machine` and `url` already at the top level, and the banner it shows is
  the placeholder text, not the real title.
- The test machine always runs through the `.tmp/phone-sim/serve.js` symlink, never
  `dist/dashboard/server.js` directly: the host's orphan reaper kills a `dist/dashboard/server.js`
  command line that is not the live port owner after 120 s.
- Never symlink the operator's `~/.config` (or any of their other dotfiles) into the test home —
  that is how the PAN-5018 run leaked into the operator's own Herdr session.
- `kill -STOP $(cat .tmp/phone-sim/machine.pid)` freezes the test machine, for checks that need a
  long-uptime peer without tearing anything down.
- The stack and the machine each pick any free port by default and record it in
  `.tmp/phone-sim/ports.json`; `phone-sim-check.mjs` and `phone-sim-rig.sh` read it back, so
  nothing needs to be told the chosen ports by hand. Pin one with `--directory-port`/
  `--account-port`/`--port` (or the matching `PHONE_SIM_*_PORT` env var) only when you need a
  specific port — the historical `8790`/`8791`/`3061` are not special, and a shared host can have
  any of them held by something unrelated indefinitely.

## Environment variables

These are read at build time.

| Variable | Default | Use |
| --- | --- | --- |
| `VITE_OVERDECK_ACCOUNT_URL` | `https://account.overdeck.ai` | The account service for sign-in and device revocation. |
| `VITE_OVERDECK_DIRECTORY_URL` | `https://connect.overdeck.ai` | The directory socket. |
| `VITE_OVERDECK_REQUEST_LOG` | unset | `1` records every routed `/api/` request and RPC tag in `globalThis.__overdeckRequestLog` (FR-14). |
| `VITE_OVERDECK_DEBUG_ERRORS` | unset | `1` appends the error code to a failed link's text, for example "Could not open a secure channel to desk. (timeout)" (PAN-5018). |

## Keys and secrets

`OverdeckKeys` holds every key and secret. It has a Swift version and a Java version. Android also
has the push path (see "Push notifications (Android)").
iOS also has the Live Activity plugin and widget extension (PAN-4839). The widget extension needs its
own App ID, `ai.overdeck.app.widgets`, registered in checklist step A1 of `RELEASE.md`.

- **Client id:** a lowercase UUID v4 per install. It is the directory `clientId`, the account
  `environment_id` and the machine `clientId`.
- **Push key pair:** one X25519 pair per install. iOS makes it with CryptoKit and Android with
  lazysodium. Only the public half reaches JavaScript. It is sent as `hello-client.publicKeyHex` and
  as `pushKeyHex` in the pairing exchange.
- **Secrets:** `account` holds the overdeck.ai device token, its id and its label. `machines` holds
  one record per paired machine: the machine key, the phone token, and this phone's own link key
  pair for that machine. A fresh link key is generated in JavaScript for every pairing
  (`generateStaticKeyPair`), because a machine refuses a link key that an active record already
  holds.
- **Storage:** on iOS, Keychain generic passwords under service `ai.overdeck.app`, readable
  after first unlock, this device only, never synchronized. The push key pair is in the shared
  access group `$(AppIdentifierPrefix)ai.overdeck.shared`, which the Notification Service
  Extension also lists. The client id, `account` and `machines` stay in the app's private group
  `$(AppIdentifierPrefix)ai.overdeck.app`, which the extension cannot read. A build without the
  shared-group entitlement stores the push key in the private group and logs
  `[OverdeckKeys] shared keychain group unavailable; notifications will show the placeholder`. The Keychain survives an uninstall, so
  the first `ensureKeys` after an install wipes it. On Android, `SharedPreferences` values are
  encrypted with an AndroidKeyStore AES-GCM key, and backup is off.
- **Reset:** `reset()` deletes everything, in both groups. Sign-out calls it.
- **`pushEnvironment()` (iOS):** `sandbox` in a Debug build and `production` in a Release build,
  so the directory sends each token to the matching APNs host. TestFlight and App Store builds are
  Release.

## Notifications (iOS)

- **Registration:** after sign-in, `src/native/push.ts` asks for notification permission once
  (while iOS reports `prompt`), calls `PushNotifications.register()` on each launch when it is
  granted, and keeps the APNs token in `localStorage` (`overdeck.pushToken`). It sends
  `push-register { platform: 'ios', token, apsEnvironment }` when the token is new and each time
  the directory socket comes online.
- **Settings switch:** Settings → Notifications turns needs-you alerts off and on
  (`overdeck.notifications`). Off sends `push-unregister`; on registers again. When iOS
  permission is denied, Settings says how to turn it on in iOS Settings.
- **Pause and types** (`src/shell/notificationPrefs.ts`, `notificationPrefsSync.ts`): a pause switch,
  two timed pauses and six notification-type switches, held in `localStorage` as
  `overdeck.notificationPrefs` (`{ revision, prefs }`). The exchange at pairing (`pairing.ts`) carries
  the current prefs in its `notificationPreferences` field; every later change syncs over
  `PUT /api/phones/self/notification-preferences` on a link channel, one machine at a time. Each
  paired machine's sync state (`synced` / `pending` / `outdated` / `failed`) tracks in
  `overdeck.notificationPrefsSynced`, surfaced in Settings as the lines under each unsynced machine.
- **Relay** (PAN-5022): the same sync also sends `prefs-store` to the directory for each paired
  machine that is behind, online or not, when the last `welcome-client` carried `prefsHeld` (a
  directory older than the relay sends none, and the phone then does not relay). The box is
  `boxTo` from `@overdeck/anywhere-channel/web`: the relay plaintext boxed from the machine's link
  secret key to its machine key. `prefs-stored ok` records the revision in
  `overdeck.notificationPrefsRelayed` and the machine shows status `relayed` ("Saved at
  overdeck.ai. <label> applies it when it connects."). `prefs-applied`, or a welcome whose
  `prefsHeld` no longer lists the machine at that revision, marks it synced. The link PUT body now
  carries `revision`, so a machine never replaces newer prefs with older ones.
- **Decryption:** the directory sends Apple only the placeholder **Overdeck · Something needs
  you** and the sealed payload `s`. The Notification Service Extension opens `s` with the push key
  and shows the real title and text. If it cannot, for example before the first unlock after a
  restart, the placeholder shows.
- **Tap:** tapping a decrypted notification opens its machine at the screen it names (`/m…`),
  also from a cold launch. A machine that is not paired opens the machine list. Only same-origin
  `/m` paths are followed. The cold-launch tap is not yet verified on a device; it is first
  checked on the PAN-4841 TestFlight install (`ACCEPTANCE.md`, "PAN-4838 iOS notifications").
- **Android:** see "Push notifications (Android)" below.

## Push notifications (Android)

The machine seals each notification to the phone's push key, and the directory forwards it to FCM
as a data-only message `{ "s": "<sealed>" }`. Android does not display a data-only message; it
wakes `OverdeckMessagingService`, also when the app is closed (not after Force stop). The service
reads the push key pair from `SecureStore`, opens the payload with `crypto_box_seal_open`
(`SealedBox`), validates it (`PushNotice`), and posts it on the `needs-you` or `updates` channel
(`PushNotifier`). A payload that does not open posts the placeholder "Overdeck — Something needs
you"; a push after sign-out posts nothing. A tap opens `ai.overdeck.app:/open#v=1&e=&p=&t=`, which
`src/shell/notificationLink.ts` turns into the machine and its `/m` screen.

- **One messaging service.** `@capacitor/push-notifications` supplies the permission prompt and the
  FCM token, but its own `MessagingService` only forwards messages to JavaScript and cannot post
  while the app is closed. The manifest removes it with `tools:node="remove"`, and
  `OverdeckMessagingService` passes new tokens to the plugin (`PushNotificationsPlugin.onNewToken`).
- **`google-services.json`.** The google-services Gradle plugin applies only when
  `android/app/google-services.json` exists. Without it the app builds and runs, and Settings shows
  "Not set up in this build": `OverdeckPush.status()` reports no Firebase app, so JavaScript never
  calls the plugin's `register()`, which would crash.
- **Registration.** `src/native/push.ts` sends `push-register { platform: 'android', token }` each
  time the directory socket comes online and whenever the token changes. Sign-out deletes the token.
- **Fixture.** `node tests/fixtures/phone-push/generate.mjs` (from the repo root) regenerates
  `tests/fixtures/phone-push/sealed-question.json` (beside the iOS `sealed-push.json`), a payload
  sealed by `sodium-native`. `SealedBoxTest` opens it with `lazysodium-java`.
- **JVM tests.** `cd apps/mobile/android && ./gradlew testDebugUnitTest` runs `SealedBoxTest` (plain
  JUnit) and `PushNoticeTest` and `PushHandlerTest` (Robolectric). Robolectric runs offline
  (`robolectric.offline=true`). Gradle fetches its SDK 35 `android-all-instrumented` jar through
  the `robolectricRuntime` configuration, and the `fetchRobolectricRuntime` task copies it into
  `app/build/robolectric-runtime/`. This setup fetches one SDK's jar, so every Robolectric test
  must pin the same SDK (today `@Config(sdk = 35)`). When you bump Robolectric or move the tests
  to another SDK, update `robolectricAndroidAllVersion` in `app/build.gradle` to the matching
  `android-all-instrumented` version; to use a second SDK, add a second `robolectricRuntime`
  coordinate. A missing jar fails with `Unable to locate dependency` / `Path is not a file:`.

## Appearance

The System/Light/Dark setting (PAN-5041, Settings → Appearance) is held in `localStorage` as
`overdeck.appearance`. The store (read, write, subscribe, resolve) lives in
`src/dashboard/frontend/src/lib/appearance.ts`, shared with the `/m` web shell (PAN-5208), and
`src/shell/appearance.ts` resolves it against the OS preference and applies it to the dashboard
theme, the status bar (`SystemBars`) and native chrome.
An inline script in `index.html` applies the `.dark` class before first paint, ahead of any JS
module load. The native plugin (`OverdeckAppearance`, `src/native/appearance.ts`) keeps its own
copy — UserDefaults on iOS, SharedPreferences on Android — used only at launch (`storedStyle()`
on iOS, `stored()` on Android) so a cold start never flashes the wrong native chrome before the
WebView's own write runs. On the iOS Simulator, change the system appearance live with
`xcrun simctl ui <udid> appearance light|dark` to exercise the System setting. On the Android
emulator, use `adb shell cmd uimode night yes|no`, and `adb shell settings put system font_scale 2.0`
for large text.

The interface theme and Match computer (PAN-7975) are a second, independent choice. [`THEMES.md`](THEMES.md)
has their states, their storage keys and the rule for the system bar icons.

## Launch

A cold start goes from the system's launch screen to the WebView and then to the first usable screen
(PAN-7943). The logo keeps its size, place and colors on the way:

- `src/shell/launchArt.ts` is the one source of the picture: colors, size and shape.
  `scripts/generate-brand-assets.mjs` writes the iOS and Android launch resources from it, and
  `vite.config.ts` puts it into `index.html`. After a change, run the script and commit what it writes.
- The native side keeps the launch screen over the WebView until `index.html` reports its first
  paint: `LaunchCover.java`, and `holdLaunchScreen` in `MainViewController.swift`. A finished or failed
  load removes it too. On Android the page also asks for the center of the window, because Capacitor
  pads a WebView older than version 140 by the system bars. The page can call nothing else there.
- `src/shell/PhoneLaunch.tsx` continues the picture while `ShellApp` has no usable screen: nobody's
  sign-in read yet, or a machine that was not reached and has no data from the last visit. It shows the
  stage after one second, and Retry and Machines after a failure. No timer holds a ready screen back.
  `src/main.tsx` shows the same failure page when the shell cannot load or crashes.
- The launch grants nothing. It shows text from the shell and calls the shell's functions; the
  phone's access stays without `admin` and `forward`.
- The browser's `/m` has its own logo animation (`LogoSting.tsx`) and does not use these files.

The launch screen has the default theme's colors, because the system draws it before the app runs.
To check a cold start on the emulator, record it with `adb shell screenrecord`, and set the airplane
mode with `adb shell cmd connectivity airplane-mode enable` to see the failure page.

## Look and shared parts

The shell and the `/m` screens share one look and one set of parts (PAN-7942), in
`src/dashboard/frontend/src/components/mobile/`:

- `phoneTokens.css` derives the phone's colors, text sizes and the 48 px target from the dashboard's
  theme tokens. A phone component takes its color, font and corner from a token and never names a
  theme. `src/main.tsx` loads the three theme sheets in the dashboard's order.
- `PhoneAppearance.tsx` is the root of both shells. `PhoneStatus` in it shows a status as a color and a word.
- A field needs no text size of its own (PAN-8568). iOS zooms the page into a field whose text is smaller
  than 16 px, and in the app the reader cannot undo that zoom. `PhoneAppearance` puts the class `phone-page`
  on the page, and one rule in `phoneTokens.css`, which starts with `:root:has(.phone-page)`, gives every
  `input`, `textarea`, `select` and editable field at least 16 px, also in a sheet or dialog that renders
  into `<body>`. The message box of a conversation stays at a fixed 16 px. As a second guard, the `viewport`
  tag of `apps/mobile/index.html` has `maximum-scale=1`. The web page `/m` does not, so a reader can zoom it.
  `src/dashboard/frontend/tests/pan-8568-phone-fields.spec.ts` checks every phone screen with a field.
- `PhonePrimitives.tsx` has the page header, the list row, the sheet, the confirmation sheet and what a
  list says while it loads, when it is empty and when it failed. They hold no data and call no route,
  so they give the phone no right that the screen around them does not have.
- `phoneConversation.css` fits the dashboard's conversation panel to the phone from the page around it:
  48 px buttons, readable times, and Send above the keyboard.
- `PhoneConversationHeader.tsx` is the one header of a conversation (PAN-8340): the bar, the "⋯" sheet and
  "About this conversation". It shows the entries of the desktop's menu and has no list of its own.
- `phoneBack.ts` lets Back close an open sheet. All open sheets share one history entry. Android's
  Back key becomes that same step only while nothing listens to `backButton` of `@capacitor/app`:
  a listener would have to call `history.back()` itself.

`src/dashboard/frontend/tests/pan-7942-phone-themes.spec.ts` checks the text contrast of every catalog
theme in light and dark, 320 px with 200% text, Back and the focus. Add a new shell screen to its page,
`src/shell/__tests__/pan-7942-phone-screens.tsx`.

## Tabs, Home and actions

A paired machine opens on Home (PAN-7945). A cold start also opens Home, of the machine in
`overdeck.currentMachine`; without one it opens the machine list, and a link opens its own target
(`takeColdStart` in `src/shell/ShellApp.tsx`). The screens are the ones of `/m`, in
`src/dashboard/frontend/src/components/mobile/`:

- `mobileNavigation.ts` has every address and the tab it belongs to. `/m` without parameters is Needs
  you; Home is `PHONE_HOME_PATH`. A new screen needs its address there and its title in
  `PhoneNavigation.tsx`.
- `phoneHistory.ts` and `phonePlace.ts` keep the history of each tab, its scroll and its focus.
- `PhoneHome.tsx`, `PhoneProjects.tsx` and `PhoneTools.tsx` are the first screens of their tabs.
- `phoneActions.tsx` has what a project and a chat can open. Add a tool there, and it is one tap from the
  project's page and two from the chat, in its "⋯" sheet.
- `phoneStart.tsx` starts a conversation. When the answer is lost, it reads the machine's list before
  another start is possible. Do not add a retry that sends again without that look.

The shell gives these screens `machineLabel`, `machineKey` and `openMachines` through
`src/shell/phoneCapabilities.ts`. They get no new right: Home shows **To approve** only when the machine
answered with that list.

`src/dashboard/frontend/tests/pan-7945-phone-navigation.spec.ts` checks Back, links and the first screen of
Home. It needs no dashboard.

## Account deletion

Settings → Delete account (PAN-5107, PAN-5892) opens the account page,
`${ACCOUNT_BASE_URL}/account`, in the system browser (`openAccountPage`, `src/shell/accountPage.ts`).
The account is deleted only there (PAN-5888: `DELETE /v1/account` with a device token answers 403),
so the app sends no request and does not sign out. Settings shows `DELETE_ON_WEB_HINT` and
`DELETE_STATEMENT` under the button (`src/shell/accountDeletionCopy.ts`); `DELETE_STATEMENT` is
pinned equal to the account page's by `tests/unit/services/account/phone-delete-copy.test.ts`.
Once the account is deleted, the directory closes the phone's socket with 4001 and the machine
list shows "overdeck.ai rejected this sign-in; sign in again" with **Sign in again**.

## Tests

```bash
npm --prefix apps/mobile test        # Vitest, happy-dom
npm run typecheck:mobile
cd apps/mobile/android && ./gradlew testDebugUnitTest assembleDebug
```

The root `npm test` does not run these tests. The CI job `mobile-android` runs the app tests, the
web build, the Capacitor sync, `testDebugUnitTest` and `assembleDebug`, and uploads the `app-debug` APK. The `test`
check requires it. Before `testDebugUnitTest`, the job fetches the Robolectric runtime through
Gradle (`./gradlew :app:fetchRobolectricRuntime`), retrying once on failure; after the unit tests,
it fails the job if Robolectric wrote `~/.m2/repository/org/robolectric`, which would mean it fell
back to its own network download instead of running offline.

Device and emulator acceptance evidence goes in one file per issue, `acceptance/PAN-<n>.md`, with
its screenshots beside it as `acceptance/pan-<n>-<step>.png`. `ACCEPTANCE.md` holds the evidence
written before PAN-5054; do not add sections to it.

## Release

[`RELEASE.md`](RELEASE.md) holds the operator's one-time store checklist, the secrets the agent asks for,
and the commands that build and upload the store builds. Android bundles are built and signed on this host;
iOS builds are archived and uploaded on the Mac rig.

## What it cannot do yet

- Reaching machines that are linked through the paired one: PAN-4887.
- Admin-only actions such as settings, the model picker, archive, share and voice. The phone token
  cannot call them, so the phone screens hide them in native shell mode.
