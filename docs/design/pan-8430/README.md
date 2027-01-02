# PAN-8430: contrast of text, field borders and focus rings, before and after

Left is main before the change (`6d7b017747c`), right is this change. Same seeded pages, 1440 px wide; the phone is 390 px. Only the picture of the **New** button is enlarged.

## What a person will notice

- **Fields have a visible edge.** Lists, text boxes and the message box had an edge that was hard to see on the same-colored card. Now it is a 1 px grey line. Buttons, cards and tables keep their faint borders, so fields stand out from them.
- **Small grey text can be read:** the time under a message, the separator beside it, and the model of a session.
- **A field with the focus has a 2 px ring in the color of the theme.** In the message box it replaces a thin line; the faint glow around it stays. Most buttons had a clear ring already and look the same, such as the one in the Settings pictures. The ring of the **New** button is now inside the button. Before, it was around it, and in Blueprint it was green on green.
- **Colored numbers and words are darker in light themes and lighter in dark ones,** for example the cost and the stuck count on the board. Dots, bars and icons keep their color.
- **Links in dark Ledger and Broadsheet are a lighter blue.**
- **Initials on a board card are dark** instead of white.

On the phone, only the edge of the message box changes: its small text could already be read.

Hints in empty fields stay grey and are still clearly fainter than typed text.

## Pictures

| Page | Broadsheet light | Broadsheet dark | Blueprint light | Blueprint dark |
| --- | --- | --- | --- | --- |
| Conversation, message box focused | [picture](conversation-broadsheet-light.webp) | [picture](conversation-broadsheet-dark.webp) | [picture](conversation-blueprint-light.webp) | [picture](conversation-blueprint-dark.webp) |
| Settings, fields and a focused button | [picture](settings-broadsheet-light.webp) | [picture](settings-broadsheet-dark.webp) | [picture](settings-blueprint-light.webp) | [picture](settings-blueprint-dark.webp) |
| Board | [picture](board-broadsheet-light.webp) | [picture](board-broadsheet-dark.webp) | [picture](board-blueprint-light.webp) | [picture](board-blueprint-dark.webp) |

[The **New** button with the focus, in the four looks, three times enlarged](new-button.webp)

[Phone, a conversation, in Broadsheet light and Blueprint dark](phone.webp)

## Every token with its old and new value

"none" means that the token is new. Ledger's values also stand in `:root` and `.dark`, for a page without a theme.

### Edge of a field: `--field-border` (new)

Before, fields used `--border` and `--input`. Those two keep their values.

| Theme | Light: old edge → new | Dark: old edge → new |
| --- | --- | --- |
| Ledger | `color-mix(in srgb, black 8%, transparent)` or `color-mix(in srgb, black 10%, transparent)` → `#7d8696` | `color-mix(in srgb, white 6%, transparent)` or `color-mix(in srgb, white 8%, transparent)` → `#69778a` |
| Broadsheet | `hsl(30 4% 88.5%)` → `#817c77` | `hsl(0 0% 22.7%)` → `#8c8c8c` |
| Blueprint | `#dbe4ea` or `#ccd0d4` → `#7d8892` | `#2a4151` or `#41505b` → `#748a9a` |
| Graphite | `#d3d7dc` or `#a4abb6` → `#7a8494` | `#393c42` or `#5b626b` → `#757e89` |
| Iris | `#dcd6ef` or `#b9b0d4` → `#897ab7` | `#433e5f` or `#645e80` → `#807a9d` |
| Kelp | `#c6dcd3` or `#91b5a7` → `#608e7c` | `#305047` or `#50736a` → `#679085` |
| Kiln | `#e1d2b9` or `#bda284` → `#a17d56` | `#564331` or `#796047` → `#9a7b5b` |
| Rosewood | `#eacfd9` or `#c698ab` → `#b0708b` | `#59394c` or `#84596e` → `#9f7187` |

### Ledger and Broadsheet, light

| Token | Old | New |
| --- | --- | --- |
| `--muted-foreground`, Ledger | `#6b7280` | `#5f6673` |
| `--muted-foreground`, Broadsheet | `hsl(35 5% 42%)` | `hsl(35 5% 39%)` |
| `--faint-foreground`, Ledger | `#9ca3af` | `var(--muted-foreground)` |
| `--faint-foreground`, Broadsheet | `hsl(35 3% 62%)` | `var(--muted-foreground)` |
| `--destructive` | `#ef4444` | `#dc2626` |
| `--destructive-ink` | not set | `#ffffff` |
| `--success-foreground`, `--state-done-foreground` | `#047857` | `#065f46` |
| `--warning-foreground` | `#b45309` | `#92400e` |
| `--signal-cost-foreground` | `#0e7490` | `#155e75` |

### Ledger and Broadsheet, dark

| Token | Old | New |
| --- | --- | --- |
| `--muted-foreground`, Broadsheet | `hsl(30 2% 66%)` | `hsl(30 2% 69%)` |
| `--faint-foreground`, Ledger | `#4b5563` | `var(--muted-foreground)` |
| `--faint-foreground`, Broadsheet | `hsl(30 1% 48%)` | `var(--muted-foreground)` |
| `--primary` | `oklch(0.588 0.217 264)` | `oklch(0.57 0.217 264)` |
| `--primary-ink`, Broadsheet | `oklch(0.7 0.19 264)` | `oklch(0.78 0.12 264)` |
| `--ring` | `oklch(0.588 0.217 264)` | `oklch(0.7 0.19 264)` |
| `--destructive-ink` | not set | `#04120c` |
| `--info-foreground`, `--state-live-foreground` | `#60a5fa` | `#84b6ff` |
| `--signal-review-foreground` | `#c084fc` | `#cf9dff` |
| `--state-stuck-foreground` | `#f87171` | `#fca5a5` |
| `--state-waiting-foreground` | `#a8a29e` | `#b8b2ad` |

### Ledger and Broadsheet, light and dark

| Token | Old | New |
| --- | --- | --- |
| `--success-ink`, `--warning-ink`, `--info-ink`, `--chrome-warning-ink` (text on a solid signal color) | not set | `#04120c` |
| `--chrome-primary-ink` | none | `var(--primary-ink, var(--primary))` |
| `--chrome-success-foreground` | none | `var(--success-foreground)` |
| `--chrome-destructive-foreground` | none | `var(--destructive-foreground)` |

`:root` and `.dark` also got `--primary-ink` (none → `oklch(0.42 0.19 264)` and `oklch(0.7 0.19 264)`), which the themes already had.

### Blueprint and the Studio themes (Graphite, Iris, Kelp, Kiln, Rosewood)

Only the edge above and three new tokens for text in the dark top bar. No existing value changes.

| Token | Old | New |
| --- | --- | --- |
| `--chrome-primary-ink` | none | `var(--chrome-mark)` |
| `--chrome-success-foreground` | none | `var(--chrome-success)` |
| `--chrome-destructive-foreground`, Blueprint | none | `#fca5a5` |
| `--chrome-destructive-foreground`, Studio themes | none | `var(--chrome-destructive)` |

In the top bar (`.chrome-control`), `--primary-ink`, `--success-foreground` and `--destructive-foreground` now take these three values.
