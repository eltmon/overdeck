# xBRIEF design archive

Open a saved HTML file directly in Chrome. Each version includes the fonts, UI and example data. GitHub's file view shows the HTML source, so download the file first. Edits stay in the tab until you export a copy.

| Version | What to look for |
| --- | --- |
| [03 · Contextual editor](03-contextual.html) | **Approved for [PAN-6949](https://github.com/eltmon/overdeck/issues/6949).** Start here. The browser controls snapshot has 45 items, 158 criteria and 190 dependencies. |
| [02 · Field editor](02-fields.html) | Earlier experiment with a separate All fields tab. Superseded by the contextual controls. |
| [01 · Reader](01-reader.html) | Initial offline reading example, dependency map and quick edits. |

Keep the approved editor's navy header, Geist typography, light split panes, mint selection, rounded dependency branches and contextual editing. Search for `tab-strip` to see four parents and four children. Click `tab-audio` to follow a dependency. Expand Verification to see commands and results. These are historical plans, independent of live execution.

The wider theme and conversation tree exploration is parked in [PAN-6953](https://github.com/eltmon/overdeck/issues/6953). It does not change the approved editor.

## Reproduce the approved prototype

From the repository root with the workspace dependencies and Playwright Chromium installed, run the following commands.

```sh
mkdir -p .tmp/xbrief
bun docs/design/mockups/xbrief/source/build.mjs .tmp/xbrief/preview.html
node docs/design/mockups/xbrief/source/verify.cjs
node docs/design/mockups/xbrief/source/verify.cjs "file://$PWD/.tmp/xbrief/preview.html"
```

The archived HTML preserves the original render. The rebuild uses the checkout's shared DagRenderer, browser controls plan and frontend dependencies. The prototype uses the [xBRIEF core field definitions](https://github.com/deftai/xBRIEF/tree/56824ed4da99b4f6817e21809d998bf463163519/schemas) with descriptions removed. The populated fixture exercises nested edits. The fonts are distributed under the [Geist](../../../../src/dashboard/frontend/public/fonts/OFL-Geist.txt) and [Geist Mono](../../../../src/dashboard/frontend/public/fonts/OFL-GeistMono.txt) licenses.
