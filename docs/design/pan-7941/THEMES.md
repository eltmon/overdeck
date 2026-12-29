# Overdeck on a phone · Eight appearance themes

[Open the walkthrough](index.html) · [See the picker](screens/picker-desktop.png) · [Foundation PRD](https://github.com/eltmon/overdeck/blob/feature/pan-7942/.pan/drafts/pan-7942.md) · [Theme selection PRD](https://github.com/eltmon/overdeck/blob/feature/pan-7975/.pan/drafts/pan-7975.md)

Download the HTML file to try the same theme across 62 screens. The settings control lives at Settings → Appearance. The left-hand selector and top demo menu are review controls only.

![Theme picker](screens/picker-desktop.png)

The phone uses Broadsheet and System by default. Match computer is optional. Studio Mac demonstrates Blueprint and Linux workstation demonstrates Kiln. Select any preview to return to manual choice. The prototype simulates the host response. The implementation must restore only a matching pairing’s cache and reject late replies.

## Home comparison

| Theme | Light | Dark |
| --- | --- | --- |
| Broadsheet | <img src="screens/broadsheet-light.png" alt="Broadsheet light" width="270"> | <img src="screens/broadsheet-dark.png" alt="Broadsheet dark" width="270"> |
| Ledger | <img src="screens/ledger-light.png" alt="Ledger light" width="270"> | <img src="screens/ledger-dark.png" alt="Ledger dark" width="270"> |
| Blueprint | <img src="screens/blueprint-light.png" alt="Blueprint light" width="270"> | <img src="screens/blueprint-dark.png" alt="Blueprint dark" width="270"> |
| Graphite | <img src="screens/graphite-light.png" alt="Graphite light" width="270"> | <img src="screens/graphite-dark.png" alt="Graphite dark" width="270"> |
| Iris | <img src="screens/iris-light.png" alt="Iris light" width="270"> | <img src="screens/iris-dark.png" alt="Iris dark" width="270"> |
| Kelp | <img src="screens/kelp-light.png" alt="Kelp light" width="270"> | <img src="screens/kelp-dark.png" alt="Kelp dark" width="270"> |
| Kiln | <img src="screens/kiln-light.png" alt="Kiln light" width="270"> | <img src="screens/kiln-dark.png" alt="Kiln dark" width="270"> |
| Rosewood | <img src="screens/rosewood-light.png" alt="Rosewood light" width="270"> | <img src="screens/rosewood-dark.png" alt="Rosewood dark" width="270"> |

## What was checked

The prototype uses a snapshot of Overdeck's shared CSS and bundled fonts. Chromium rendered the 16 combinations at widths of 320, 390 and 430 pixels, with regular and larger text. We checked for horizontal overflow on Home, Appearance, chat, approval, Settings, launch, older-client refusal and changes. The navigation check found no unresolved targets across 62 screens. Reload, OS mode change, machine switch, manual override and older-host fallback passed.

The initial dark Ledger and Broadsheet button samples measured 4.35:1. A shared phone fill derived from 93% primary and 7% black raised the minimum sampled result to 4.89:1. Samples covered button text, header, metadata and navigation on Home. Use measured contrast as the acceptance condition. The installed app still needs the full element, state, device and screen-reader matrix.
