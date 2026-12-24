# PAN-7134: Blueprint beside its mockup, and Ledger and Broadsheet before and after

The mockup is [docs/design/mockups/xbrief-theme/index.html](../mockups/xbrief-theme/index.html). Each picture has the dashboard on the left and the mockup on the right. They come from `tests/profiling/pan-7134-compare-shots.spec.ts`, with the seeded pages of `tests/fixtures/theme-pages.ts`.

## Blueprint and the mockup

The bar is 48 px high, the mockup 52 px, and it has the controls the product has (low-cost mode, health, speech). The "Live updates are delayed" row is the test setup. This holds for every row and is accepted.

| Screen | Mode | Width | Differences | Result | Picture |
|---|---|---|---|---|---|
| home | light | 1440 | Name, facts, cards and table match. The spend figure is cyan, because cyan marks money; the mockup left it plain. The header of the page sits on a card surface. | Accepted | [picture](home-1440-light.webp) |
| home | dark | 1440 | Name, facts, cards and table match. The spend figure is cyan, because cyan marks money; the mockup left it plain. The header of the page sits on a card surface. | Accepted | [picture](home-1440-dark.webp) |
| home | light | 390 | As at 1440 px. The project name and the two buttons stack as the product stacks them. | Accepted | [picture](home-390-light.webp) |
| home | dark | 390 | As at 1440 px. The project name and the two buttons stack as the product stacks them. | Accepted |  |
| conversation | light | 1440 | Bubble, links, code and selected row match. Tool rows have the accent fill, the mockup the navigation fill. Shiki colors the code blocks. Times are faint (see below). | Accepted | [picture](conversation-1440-light.webp) |
| conversation | dark | 1440 | Bubble, links, code and selected row match. Tool rows have the accent fill, the mockup the navigation fill. Shiki colors the code blocks. Times are faint (see below). | Accepted | [picture](conversation-1440-dark.webp) |
| conversation | light | 390 | As at 1440 px. The agents rail is folded to a strip, which the mockup does not have. | Accepted |  |
| conversation | dark | 390 | As at 1440 px. The agents rail is folded to a strip, which the mockup does not have. | Accepted | [picture](conversation-390-dark.webp) |
| issue | light | 1440 | Working is blue, done is leaf green, the tab underline is teal. The product draws a list of tabs and steps, the mockup a timeline. The selected issue in the left column has the mint fill without a rail. The working task has a bright border in dark mode (see below). | Accepted | [picture](issue-1440-light.webp) |
| issue | dark | 1440 | Working is blue, done is leaf green, the tab underline is teal. The product draws a list of tabs and steps, the mockup a timeline. The selected issue in the left column has the mint fill without a rail. The working task has a bright border in dark mode (see below). | Accepted | [picture](issue-1440-dark.webp) |
| issue | light | 390 | As at 1440 px. | Accepted |  |
| issue | dark | 390 | As at 1440 px. | Accepted |  |
| settings | light | 1440 | The selected section has the mint fill and the rail. The mockup opens Appearance, the product Model Routing. An off switch has a lighter track. | Accepted | [picture](settings-1440-light.webp) |
| settings | dark | 1440 | The selected section has the mint fill and the rail. The mockup opens Appearance, the product Model Routing. An off switch has a lighter track. | Accepted |  |
| settings | light | 390 | The product hides the section list at this width; the mockup shows it as a row. | Accepted |  |
| settings | dark | 390 | The product hides the section list at this width; the mockup shows it as a row. | Accepted |  |
| dialog | light | 1440 | Panel, field wells, border, scrim and focus ring match. The disabled button is faded teal, the mockup gray. The fields differ, because the product's dialog is another form. | Accepted |  |
| dialog | dark | 1440 | Panel, field wells, border, scrim and focus ring match. The disabled button is faded teal, the mockup gray. The fields differ, because the product's dialog is another form. | Accepted | [picture](dialog-1440-dark.webp) |
| dialog | light | 390 | The product opens the dialog as a sheet at the bottom. | Accepted |  |
| dialog | dark | 390 | The product opens the dialog as a sheet at the bottom. | Accepted |  |
| menu | light | 1440 | Surface, dividers, muted lines and the red item match. Shown is the agents menu, because it opens under the navy bar; the mockup shows a conversation menu. | Accepted | [picture](menu-1440-light.webp) |
| menu | dark | 1440 | Surface, dividers, muted lines and the red item match. Shown is the agents menu, because it opens under the navy bar; the mockup shows a conversation menu. | Accepted |  |
| menu | light | 390 | As at 1440 px. | Accepted |  |
| menu | dark | 390 | As at 1440 px. | Accepted |  |
| terminal | light | 1440 | The background is the palette's. No session runs in the test, so there is no text to compare; a unit test checks the contrast of its colors. A black frame surrounds the terminal (see below). | Accepted |  |
| terminal | dark | 1440 | The background is the palette's. No session runs in the test, so there is no text to compare; a unit test checks the contrast of its colors. A black frame surrounds the terminal (see below). | Accepted | [picture](terminal-1440-dark.webp) |
| terminal | light | 390 | As at 1440 px. | Accepted |  |
| terminal | dark | 390 | As at 1440 px. The frame is not visible here. | Accepted |  |

### Found and fixed

- The "!" on the "Auto-resume frozen" chip was amber on amber. It now reads `--chrome-warning-ink`.
- The badges and the model name on a selected issue were below 4.5 to 1 on the mint fill. They now read `--selection-foreground`.
- A selected conversation or agent row lost its mint fill under the pointer, because the hover rule won. Both rows now have their own hover rule.
- The action buttons of Simple mode were white on light mint in dark mode, 1.48 to 1. Buttons on a solid red, green, amber or blue had a text shade of that same color, as low as 1.13 to 1. Both now read an ink token. Ledger and Broadsheet keep their colors.
- The "Hand off" button on amber had the same fault, and so did three buttons that turn solid red or amber under the pointer. An extension icon's badge without a color of its own was white on near-white in dark mode. All are fixed in Blueprint. Dark Ledger and Broadsheet keep the white badge, 1.24 and 1.14 to 1, because this change leaves those themes alone.
- The plan viewer reads its header, export button, marks and tints from `--viewer-*`, which only Blueprint sets. So it looks the same in the dashboard, in its own window and on the npx page, and it keeps its colors in Ledger and Broadsheet.
- A finished step of a conversation fork was teal, the action color. It is now green.
- The token graph in the top bar (PAN-7208) drew its line in the page's blue, dark on navy. The bar now has its own colors for the line and for the dashed line of an unknown rate.
- The words beside the health dot ("Updates delayed", "Restarting…", "Offline", PAN-7212) take the top bar's colors. `tests/pan-7212-notices-in-place.spec.ts` checks them in Blueprint, light and dark, while a server stops and starts.
- Three text colors of the mockup changed, because they were too faint on a selected row or a tint: "stuck" and "waiting" in dark mode, and warning text in light mode.

### Accepted, the same in every theme

- **Faint text.** Message times and their separators are drawn at 30% of the muted color, and the "Just now" label in the left column has a literal green. All are below 4.5 to 1 in Broadsheet too, which `tests/pan-7134-blueprint.spec.ts` checks.
- **Cost estimates in Settings, Tiered Execution** use Tailwind's cyan, 3.7 to 1 on white. That section is not part of the automated sweep, because its content depends on the machine.
- **A bright border in dark mode** around the working task and the Retry button. Tailwind drops an opacity such as `/40` on a token color, so the default border color shows. The recorded look of Ledger and Broadsheet has it as well.
- **The black frame around the terminal** is the terminal library's own background in the padding. It shows with the built-in palettes too.
- **Button hover.** The product fades a button under the pointer; the mockup darkens it.
- **Shiki and Monaco** keep their own code colors.
- **The phone tab bar** of `/m` is not in the mockup.

## Ledger and Broadsheet, before and after

Differing pixels from `tests/profiling/pan-7134-look-pixels.spec.ts`. Before is commit `3ae11666aad` (no style change yet), after is commit `bd33f289716` (every theme change of this issue). The Appearance cards in Settings changed on purpose; they are below the visible part of the page.

| Page | Broadsheet light | Broadsheet dark | Ledger light | Ledger dark |
|---|---|---|---|---|
| project-home | 0 | 0 | 0 | 0 |
| conversations | 0 | 0 | 0 | 0 |
| conversation | 0 | 0 | 0 | 0 |
| issue-tab | 0 | 0 | 0 | 0 |
| issue-drawer | 0 | 0 | 0 | 0 |
| work-board | 0 | 0 | 0 | 0 |
| settings | 0 | 0 | 0 | 0 |
| narrow | 0 | 0 | 0 | 0 |
| phone | 0 | 0 | 0 | 0 |

`tests/pan-7134-theme-parity.spec.ts` compares computed colors, borders, shadows and type with `look-baseline.json` on every pull request. The baseline was first recorded at commit `c5c987519f6`, before any style change of this issue, and again from main at `bed9ed35998`, because the connection sign (PAN-7212) now stands in the health dot's place on these pages. In the second recording all 2,804 entries that both have are the same; only the health dot is gone. This branch passes against both, each on its own version of main.
