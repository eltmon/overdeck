# Themes in the phone app

How the app chooses, stores and applies its interface theme (PAN-7975). The guide for users is
[`configuration/appearance.mdx`](../../configuration/appearance.mdx), "Theme of the Overdeck app".

Two choices are independent:

| Choice | Where | On `<html>` |
| --- | --- | --- |
| System, Light or Dark | `src/shell/appearance.ts`, key `overdeck.appearance` | the `dark` class |
| Interface theme | `src/shell/phoneTheme.ts` | `data-theme` |

The list of themes is `DESIGN_LANGUAGE_IDS` in `packages/contracts/src/design-language.ts`. The picker, the
validation and the tests read it, so a new theme needs no second list here. Terminal and code color themes
(`ui.color_theme`) are a third thing, and the app does not match them.

## What is stored

All of it is in `localStorage`, on the phone only. Sign-out clears it.

| Key | Value |
| --- | --- |
| `overdeck.phoneTheme` | The theme chosen on this phone. Default `broadsheet`. |
| `overdeck.phoneTheme.matchComputer` | `on` or `off`. Default off. |
| `overdeck.phoneTheme.machine` | The machine opened last, as `<account's device id>/<environment id>` |
| `overdeck.phoneTheme.matched` | For each such machine its last answer: a theme id, `!older` or `!unknown` |
| `overdeck.ui.designLanguage` | The theme on screen. `index.html` and the shared `useDesignLanguage` read it. |

The WebView writes storage to disk with a delay of some seconds, so a choice made just before the app is killed
can be lost. An invalid value counts as absent. `index.html` has no list of themes: it sets the stored id as it is, and
`main.tsx` checks it before React renders.

## States

"Own" is the theme chosen on the phone. "Last" is the last valid id of the machine opened last.

| Match computer | Last answer of the machine | Theme | Line in Settings |
| --- | --- | --- | --- |
| off | any | own | What the switch does |
| on | none yet | own | It is shared the next time the machine is opened |
| on | a known id | last | From which computer |
| on | a known id, then no answer | last | The computer did not answer |
| on | none yet, then no answer | own | The computer did not answer |
| on | `!older` (403, 404 or 405) | own | The computer has an older Overdeck |
| on | `!unknown` (200 without a known id) | own | The app does not know the theme |

An older server answers 403 and not 404: it requires `admin` for a path that it does not know, and a phone
never has `admin`.

| Event | What happens |
| --- | --- |
| Launch | The stored theme is on the page before the first frame, below the launch picture. The theme waits for no network. |
| The connection to the open machine becomes live | One `GET /api/phones/self/appearance`, if matching is on. This covers opening, switching, and a return to the app that connects again. |
| No answer in 10 seconds, a network error, or a 5xx | The state above. No second try until the next live connection. |
| Another machine is opened | The read in flight ends, and the other machine's last theme applies before the page reloads. A late answer is dropped. |
| Settings is opened from a machine | The machine is left, its last theme and name stay. |
| Match computer is turned on in Settings | No connection. The last answer applies, or the own theme. |
| A theme is chosen | It becomes the own theme, and matching goes off. |
| Forget, or the machine removed this phone | That machine's answer is deleted. |
| Sign-out | Everything is deleted: Broadsheet, System, off. |

The phone never writes to the computer. The route needs `read:state` and the credential of a paired phone,
and answers with the theme id only.

## System bars

`src/shell/systemBars.ts` picks light or dark icons for each bar by what is below it:

| Platform | Below the bars | Icons follow |
| --- | --- | --- |
| iOS, and Android with WebView 140 or later | The page | What the page paints at that edge. Blueprint, Kelp and Kiln have a dark header in light mode, so their status icons are light there, while the native controls stay light. |
| Android with an older WebView | The window, because Capacitor keeps the page out of the bars | Light or dark. The bars do not take the theme's colors there. |

The page's safe-area inset tells the two apart: it is 0 in the second case. The app measures again after a change
of theme, mode or page, and sets the bars again after a turn or a return to the app.

Android 15 and later: `MainActivity` names a transparent navigation bar color. Without it the system forces
dark navigation icons on an app that started in light mode, also after a change to dark.

iOS: the `SystemBars` plugin ignores which bar is meant, and iOS colors the home indicator by itself. The app
therefore sets the status bar only.

The launch picture (PAN-7943, `src/shell/launchArt.ts`) has the default theme's colors, because the system draws it
before the app runs. It covers the page until the first usable screen, which then shows in the stored theme.
