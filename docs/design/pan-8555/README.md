# PAN-8555: faded line colors, before and after

Left is main before the change, right is this change. The board with the same seeded data, 1440 px wide. The pink bar only separates the two.

## What a person will notice

- **Dark mode: no more almost white outlines.** Cards, boxes and dividers have the faint line of the theme. A box that warns has its faint amber or red line, as the code always said.
- **Light mode looks almost the same.** The lines were a light grey there too.
- **Dragging a card:** the column under it gets an outline in the ring color, not in the text color.
- **A field keeps a clear edge.** The few fields with a faded edge now take the full color.

On the Settings, board and issue pages of the test data, dark Broadsheet and Blueprint had 38 elements with an almost white line before, and none after.

## Pictures

| Theme | Light | Dark |
| --- | --- | --- |
| Broadsheet | [picture](board-broadsheet-light.webp) | [picture](board-broadsheet-dark.webp) |
| Blueprint | [picture](board-blueprint-light.webp) | [picture](board-blueprint-dark.webp) |
| Ledger | [picture](board-ledger-light.webp) | [picture](board-ledger-dark.webp) |
