# The 72 major dependency updates (2026-12-28)

Of the 72 packages that are a major version behind (a jump where the maker says something may break), I recommend updating 38 now, leaving 26 for later and not updating 8. Start with [T1](https://github.com/eltmon/overdeck/issues/7811), which removes packages nothing uses, then [T11](https://github.com/eltmon/overdeck/issues/7821), which moves the desktop app to Electron 45, because Electron 43 loses support when 46 ships. One question for you: should we raise the lowest Node version we support from 22.16 to 22.22.2 (I recommend yes, because our `posthog-node` 5.53 already asks for `^20.20.0 || >=22.22.0`, so 22.16 to 22.21 is outside what a package we ship supports; a yes also means updating Node on the machine where agents run the tests, which has 22.22.0)?

## The twelve tickets

| Ticket | Packages | What it brings | Size |
|---|---|---|---|
| [T1](https://github.com/eltmon/overdeck/issues/7811) | `conf` (root and desktop), `execa`, `react-chartjs-2`, `ssh2`, `autoevals` | Removes packages nothing uses | S, 1 hour |
| [T2](https://github.com/eltmon/overdeck/issues/7812) | `chalk`, `ora`, `commander`, `inquirer` 14, removes `@types/inquirer` | The command line on maintained versions | M, 2 hours |
| [T3](https://github.com/eltmon/overdeck/issues/7813) | `@linear/sdk`, `web-push`, `croner`, `es-module-lexer`, `@typesafe-ai/sdk` | One Linear SDK instead of two; a clock-change repair | M, 2 hours |
| [T4](https://github.com/eltmon/overdeck/issues/7814) | `@anthropic-ai/sdk`, `ai`, `@ai-sdk/openai` | Current AI SDKs | S, 1 hour |
| [T5](https://github.com/eltmon/overdeck/issues/7815) | `sonner`, `lucide-react`, `framer-motion`, `entities`, `zustand`, `react-grab` | Toast repairs, a smaller start bundle | M, 2 hours |
| [T6](https://github.com/eltmon/overdeck/issues/7816) | `monaco-editor`, `lexical`, `@lexical/react` | Newer code viewer, repairs in the message box | M, 2 hours |
| [T7](https://github.com/eltmon/overdeck/issues/7817) | the five `@betteroffice/*` | Newer engine for Word, PowerPoint and Excel files | M, 2 hours |
| [T8](https://github.com/eltmon/overdeck/issues/7818) | `eslint` 10, both `@typescript-eslint/*` 8, both `@commitlint/*` 21 | A supported linter | M, 2 hours |
| [T9](https://github.com/eltmon/overdeck/issues/7819) | `typescript` 6.0.3, `typedoc`, `@types/node` 22 | The step before TypeScript 7. Starts after [T8](https://github.com/eltmon/overdeck/issues/7818) | M, 2 hours |
| [T10](https://github.com/eltmon/overdeck/issues/7820) | `tsdown`, `oxc-transform-react`, `@testing-library/jest-dom` 7 | Newer build and test tools | S, 1 hour |
| [T11](https://github.com/eltmon/overdeck/issues/7821) | `electron` | Chrome 156 in the desktop app, stays supported | M, 2 hours |
| [T12](https://github.com/eltmon/overdeck/issues/7822) | `@posthog/cli` goes, `hog` comes | Off PostHog's retired command line tool | S, 1 hour |

Times are machine time. A CI run on `main` took 13 to 30 minutes (median 16) and the three-platform desktop build 28 to 32 minutes. Every ticket changes `bun.lock`, which starts the desktop build, so one round is about 30 minutes. **S** is two rounds, about 1 hour: few call sites, behavior stays. **M** is four rounds, about 2 hours: code changes in several places, changed behavior, or pictures. **P** is a project of several pull requests. The round length is measured; how many rounds a ticket needs is an estimate. Waiting for review is not included.

## All 72 packages

"From" is the version installed on 2026-12-28. The time of a package marked "now" is the time of its whole ticket, not of that row.

| Package | From | To | What it brings | What breaks for us | Time | Answer |
|---|---|---|---|---|---|---|
| `toml` | 4.3.0 | 5 | Repairs four high findings | Integers beyond the safe range now throw; one caller, `src/lib/herdr-setup/config-edit.ts` | S, inside PAN-7804 | now, [PAN-7804](https://github.com/eltmon/overdeck/issues/7804) |
| `happy-dom` | 20.10.6 | 21 | Repairs high findings | Style sheets and iframes no longer load by default; tests only | S, inside PAN-7804 | now, [PAN-7804](https://github.com/eltmon/overdeck/issues/7804) |
| `chalk` | 5.6.2 | 6 | Faster | Needs Node 22; a numeric `FORCE_COLOR` is now an exact level | M, 2 hours | now, [T2](https://github.com/eltmon/overdeck/issues/7812) |
| `ora` | 8.2.0 | 10 | Cleaner redraw | Needs Node 22; no call changes | M, 2 hours | now, [T2](https://github.com/eltmon/overdeck/issues/7812) |
| `commander` | 12.1.0 | 15 | Fixes again (12 gets none) | Extra arguments become an error: decide per command, or `allowExcessArguments()` | M, 2 hours | now, [T2](https://github.com/eltmon/overdeck/issues/7812) |
| `inquirer` | 9.3.8 | 14 | Own types, fewer packages | `type: 'list'` becomes `'select'` in `install.ts` and `restore.ts`; stop at 14 (15 and 16 need Node 22.22.2) and skip 14.3.0 | M, 2 hours | now, [T2](https://github.com/eltmon/overdeck/issues/7812) |
| `@linear/sdk` | 70.0.0 and 29.0.0 | 104 | One copy instead of two | Nothing we call or read is gone; two `package.json` files change | M, 2 hours | now, [T3](https://github.com/eltmon/overdeck/issues/7813) |
| `web-push` | 3.6.7 | 4 | ES module, one package fewer (`minimist`) | No default export: `import * as webpush` in two files under `src/lib/push/` | M, 2 hours | now, [T3](https://github.com/eltmon/overdeck/issues/7813) |
| `croner` | 10.0.1 | 11 | Repairs a wrong list of next times at the clock change | A daily job in the skipped hour runs at 03:00, not 03:30 | M, 2 hours | now, [T3](https://github.com/eltmon/overdeck/issues/7813) |
| `es-module-lexer` | 2.3.2 | 3 | Current major | `initSync` is gone and record fields are renamed: `src/lib/bundle-imports.ts` | M, 2 hours | now, [T3](https://github.com/eltmon/overdeck/issues/7813) |
| `@typesafe-ai/sdk` | 0.6.0 | 0.7 | Current release | Needs Node 22; only `src/lib/jev/` uses it | M, 2 hours | now, [T3](https://github.com/eltmon/overdeck/issues/7813) |
| `@anthropic-ai/sdk` | 0.96.0 | 1 | First stable major; licence is now Apache 2.0 | The new API version refuses `temperature`: we take it out, so models that still accept it answer a little less evenly | S, 1 hour | now, [T4](https://github.com/eltmon/overdeck/issues/7814) |
| `ai` | 6.0.291 | 7 | Current major | `system` becomes `instructions`; the type check cannot see the tools, so run one real whiteboard turn | S, 1 hour | now, [T4](https://github.com/eltmon/overdeck/issues/7814) |
| `@ai-sdk/openai` | 3.0.118 | 4 | Goes with `ai` 7 | Nothing we call changes | S, 1 hour | now, [T4](https://github.com/eltmon/overdeck/issues/7814) |
| `sonner` | 1.7.4 | 2 | Mostly repairs | Look at pictures of the toasts | M, 2 hours | now, [T5](https://github.com/eltmon/overdeck/issues/7815) |
| `lucide-react` | 0.400.0 | 1 | First stable major | The `Github` icon is gone (2 files); 512 files import icons, so look at pictures | M, 2 hours | now, [T5](https://github.com/eltmon/overdeck/issues/7815) |
| `framer-motion` | 11.18.2 | 15 | Smaller start bundle | Used in two God View files | M, 2 hours | now, [T5](https://github.com/eltmon/overdeck/issues/7815) |
| `entities` | 8.1.0 | 9 | Faster | The two functions we call do not change | M, 2 hours | now, [T5](https://github.com/eltmon/overdeck/issues/7815) |
| `zustand` | 4.5.7 | 5 | Current major | A selector that returns a new object each time now loops forever; 82 files create a store | M, 2 hours | now, [T5](https://github.com/eltmon/overdeck/issues/7815) |
| `react-grab` | 0.1.32 | 0.2 | Current release | Nothing we import is gone; it has a new publisher, so look at it first | M, 2 hours | now, [T5](https://github.com/eltmon/overdeck/issues/7815) |
| `monaco-editor` | 0.55.1 | 0.58 | Newer editor core | All eight `monaco-editor/esm/vs/...` paths change; hovers no longer load remote images | M, 2 hours | now, [T6](https://github.com/eltmon/overdeck/issues/7816) |
| `lexical` | 0.41.0 | 0.54 | Repairs in the message box | Ten breaking changes in parts we use, none in calls we make; test typing, paste, undo and an input method | M, 2 hours | now, [T6](https://github.com/eltmon/overdeck/issues/7816) |
| `@lexical/react` | 0.41.0 | 0.54 | Goes with `lexical` | As `lexical` | M, 2 hours | now, [T6](https://github.com/eltmon/overdeck/issues/7816) |
| `@betteroffice/docx` | 0.5.1 | 0.7 | Newer Word engine | No release notes: compare pictures of the sample files | M, 2 hours | now, [T7](https://github.com/eltmon/overdeck/issues/7817) |
| `@betteroffice/pptx` | 0.5.1 | 0.7 | Newer PowerPoint engine | No release notes: compare pictures of the sample files | M, 2 hours | now, [T7](https://github.com/eltmon/overdeck/issues/7817) |
| `@betteroffice/xlsx` | 0.5.1 | 0.7 | Newer Excel engine | No release notes: compare pictures of the sample files | M, 2 hours | now, [T7](https://github.com/eltmon/overdeck/issues/7817) |
| `@betteroffice/fonts` | 0.4.0 | 0.6 | Goes with the engines | Compare pictures of the sample files | M, 2 hours | now, [T7](https://github.com/eltmon/overdeck/issues/7817) |
| `@betteroffice/fonts-cjk` | 0.4.0 | 0.6 | Goes with the engines | Check a file with Chinese, Japanese or Korean text | M, 2 hours | now, [T7](https://github.com/eltmon/overdeck/issues/7817) |
| `eslint` | 8.57.1 | 10 | Supported again (8 has had no support since 2024) | The configuration file changes format; the `lint` script, `lint-changed.mjs` and its tests change | M, 2 hours | now, [T8](https://github.com/eltmon/overdeck/issues/7818) |
| `@typescript-eslint/eslint-plugin` | 6.21.0 | 8 | Needed for ESLint 10 and TypeScript 6 | Goes with the new configuration | M, 2 hours | now, [T8](https://github.com/eltmon/overdeck/issues/7818) |
| `@typescript-eslint/parser` | 6.21.0 | 8 | Needed for ESLint 10 and TypeScript 6 | Goes with the new configuration | M, 2 hours | now, [T8](https://github.com/eltmon/overdeck/issues/7818) |
| `@commitlint/cli` | 20.5.3 | 21 | Current major | Needs Node 22.12; only the output looks different | M, 2 hours | now, [T8](https://github.com/eltmon/overdeck/issues/7818) |
| `@commitlint/config-conventional` | 20.5.3 | 21 | Current major | Goes with `@commitlint/cli` | M, 2 hours | now, [T8](https://github.com/eltmon/overdeck/issues/7818) |
| `@effect/language-service` | 0.84.2 | 0.87 | Works with the newer TypeScript | The counts in `lint:effect-diagnostics` may change | M, 2 hours | now, [T9](https://github.com/eltmon/overdeck/issues/7819) |
| `typedoc` | 0.25.13 | 0.28 | Reads TypeScript up to 6.0 | Only `npm run docs` uses it | M, 2 hours | now, [T9](https://github.com/eltmon/overdeck/issues/7819) |
| `tsdown` | 0.21.10 | 0.23 | Newer bundler | Needs Node 22.18 to build; compare the packed files | S, 1 hour | now, [T10](https://github.com/eltmon/overdeck/issues/7820) |
| `oxc-transform-react` | 0.152.0 | 0.163 | Newer React Compiler | Check the compiler baseline | S, 1 hour | now, [T10](https://github.com/eltmon/overdeck/issues/7820) |
| `electron` | 43.8.13 | 45 | Chrome 156 instead of 150; 43 loses support when 46 ships | Drops macOS 12; screen sharing is asked under a new name; check per-tab zoom | M, 2 hours | now, [T11](https://github.com/eltmon/overdeck/issues/7821) |
| `typescript` | 5.9.3 | 7 | Several times faster | The old programming interface is gone; typescript-eslint, typedoc and five of our scripts use it | P, a project | later, because those tools cannot use 7 yet. **6.0.3 is taken now** in [T9](https://github.com/eltmon/overdeck/issues/7819). Reopens when those tools support 7. |
| `tailwindcss` | 3.4.19 | 4 | Faster build engine | Renamed classes and new default borders in 2,224 page files, plus the phone app and OKF viewer | P, a project | later, because every screen needs pictures. Reopens when you want it as a project. |
| `vitest` | 4.1.11 | 5 | Faster | `@effect/vitest` allows only below 5 and `evalite` builds on 4 | P, a project | taken: 5.1.2 with Effect 4.2.2 ([#4551](https://github.com/eltmon/overdeck/issues/4551)), because `@effect/vitest` 4.2.2 needs Vitest 5 |
| `@vitest/coverage-v8` | 4.1.11 | 5 | Goes with `vitest` 5 | Moves only with `vitest` | P, a project | taken: 5.1.2 with `vitest` ([#4551](https://github.com/eltmon/overdeck/issues/4551)) |
| `@testing-library/jest-dom` | 6.10.0 | 8 | Current major | 8 needs Vitest 5 | S, 1 hour | later, because 8 needs Vitest 5. **7 is taken now** in [T10](https://github.com/eltmon/overdeck/issues/7820), because our 6.10.0 was withdrawn as a wrong release. 8 is possible since [#4551](https://github.com/eltmon/overdeck/issues/4551) brought Vitest 5. |
| `@capacitor/android` | 8.6.0 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/app` | 8.1.2 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/browser` | 8.0.5 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/cli` | 8.6.0 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/core` | 8.6.0 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/filesystem` | 8.1.6 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/ios` | 8.6.0 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/push-notifications` | 8.1.3 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `@capacitor/share` | 8.0.3 | 9 | Support for the newest iOS and Android tools | The command line needs Node 24, iOS 16 becomes the minimum, Android needs SDK 37 | P, a project | later, because our CI has Node 22 and we support iOS 15. Reopens when CI has Node 24. |
| `undici` | 6.28.1 | 8 | Nothing extra: 6.29.2 has the same repairs ([PAN-7804](https://github.com/eltmon/overdeck/issues/7804)) | Fails with Node 22's own `fetch`: `invalid onRequestStart method` | S, 1 hour | later, because it breaks how we talk to GitHub and the local door. Reopens when our lowest Node has a matching `fetch`. |
| `posthog-node` | 5.53.0 | 6 | Current major; 5 still gets security fixes for a year | We would lose the command line's usage data as our code is | M, 2 hours | later, because our own sending code must change with it. Reopens when we next change telemetry, or by autumn 2027. |
| `jsdom` | 27.4.0 | 31 | No finding waits for it | Needs Node 22.22.2; the machine where agents run tests has 22.22.0 | S, 1 hour | later, because it is tests only. Reopens when that machine has 22.22.2. |
| `js-yaml` | 4.3.2 | 5 | Nothing we need: 4 is still maintained | Reads users' settings files differently (an empty file throws, `<<` is not merged); 21 imports change | S, 1 hour | later, because users' settings could be read differently. Reopens when 4 gets no more fixes. |
| `mermaid` | 11.17.2 | 13 | Current major | Split into about 30 packages; new link syntax must first be covered by our guard | S, 1 hour | later, because 13.0.0 is only 12 days old. Reopens when 13.1 is out. |
| `werift` | 0.25.1 | 0.29 | No finding waits for it | Changes how a connection chooses its route; phone links and shared sessions depend on that | S, 1 hour | later, because it cannot be tested without real networks. Reopens when a phone-link ticket can test it on real networks. |
| `@peculiar/asn1-schema` | 2.11.1 | 3 | Nothing we need | Must match `@peculiar/x509` | S, 1 hour | later, because `acme-client` 5.4.0 needs `x509` 1. Reopens when `acme-client` moves. |
| `@peculiar/x509` | 1.14.3 | 3 | Nothing we need | `acme-client` 5.4.0 needs 1; we use it in one test | S, 1 hour | later, because `acme-client` 5.4.0 needs 1. Reopens when `acme-client` moves. |
| `@fontsource/jetbrains-mono` | 5.3.0 | 6 | Nothing we need | God View only | S, 1 hour | later, because 6.0.1 is one day old. Reopens when 2027-01-03 has passed. |
| `@fontsource/space-grotesk` | 5.3.0 | 6 | Nothing we need | God View only | S, 1 hour | later, because 6.0.1 is one day old. Reopens when 2027-01-03 has passed. |
| `ts-morph` | 28.0.0 | 29 | Nothing we need | Used by one finished rename script | S, 1 hour | later, because 29 is under 7 days old. Reopens when that script is needed again. |
| `@google-cloud/speech` | 7.5.0 | 8 | Current major | Depends on whether we keep the package | S, 1 hour | later, because [PAN-7803](https://github.com/eltmon/overdeck/issues/7803) decides whether we keep it at all. Reopens when [PAN-7803](https://github.com/eltmon/overdeck/issues/7803) is decided. |
| `conf` | 12.0.0 and 13.1.0 | 16 | Nothing: we do not use it | Nothing imports it, in root or desktop | S, 1 hour | not, because nothing imports it. [T1](https://github.com/eltmon/overdeck/issues/7811) removes it |
| `execa` | 8.0.1 | 10 | Nothing: we do not use it | Only two tests name it, and they test their own mock | S, 1 hour | not, because nothing imports it. [T1](https://github.com/eltmon/overdeck/issues/7811) removes it |
| `react-chartjs-2` | 5.3.1 | 6 | Nothing: we do not use it | The charts use `chart.js` directly | S, 1 hour | not, because nothing imports it. [T1](https://github.com/eltmon/overdeck/issues/7811) removes it |
| `ssh2` | 1.17.0 | 2 | Nothing: we do not use it | Also named in the server's build configuration and `docs/BUILD.md` | S, 1 hour | not, because nothing imports it. [T1](https://github.com/eltmon/overdeck/issues/7811) removes it |
| `autoevals` | 0.3.0 | 0.6 | Nothing: we do not use it | Nothing imports it | S, 1 hour | not, because nothing imports it. [T1](https://github.com/eltmon/overdeck/issues/7811) removes it |
| `@types/inquirer` | 9.0.10 | 10 | Nothing: 10 is an empty stub | `inquirer` brings its own types | M, 2 hours | not, because `inquirer` 14 has its own types. [T2](https://github.com/eltmon/overdeck/issues/7812) removes it |
| `@types/node` | 20.19.43 and 22.20.4 | 26 | Types for a Node we do not run | Types must match the Node we run | M, 2 hours | not, because we do not run Node 26. **22 is taken now** for every copy in [T9](https://github.com/eltmon/overdeck/issues/7819) |
| `@posthog/cli` | 0.8.4 | 0.20 | Nothing: PostHog has retired it | `release.ts` uploads source maps with it | S, 1 hour | not, because PostHog has retired it and points to `hog`. [T12](https://github.com/eltmon/overdeck/issues/7822) moves us |

## Changed since the list was made

A second `bun outdated --filter '*'` run on 2026-12-28 shows the same 72 packages, and no answer changed. `oxc-transform-react` 0.164.0 (published 2026-12-21) is newer than the target 0.163; [T10](https://github.com/eltmon/overdeck/issues/7820) says to take it only once it is 7 days old and its release notes change nothing for us. Looking at our code again corrected four details, all written into the tickets:

- `execa` is mocked in two tests, not one: also `tests/integration/cli/doctor.test.ts`.
- `zustand`'s `persist` is used in two files, not one.
- `inquirer` 14.3.0 needs Node 22.22.2, while 14.3.1 and 14.3.2 run on 22.13.
- Electron 45 will obey a zoom setting our desktop code already sets and Electron 43 ignores, so per-tab zoom needs a check.

To queue the tickets after you have read this list (they are not in the order book yet):

    pan orders add 2026-12-28-dependencies-up-to-date PAN-7811 PAN-7821 PAN-7812 PAN-7813 PAN-7814 PAN-7815 PAN-7816 PAN-7817 PAN-7818 PAN-7819 PAN-7820 PAN-7822 --plan-at-pickup
