---
name: stitch-setup
description: Set up and use Google Stitch. Connect the Stitch design server, write a DESIGN.md from Stitch, and turn Stitch designs into React components. Use when a task names Stitch and no stitch pack skill is loaded.
---

# Stitch setup

Google's own Stitch skills and its design server come in Overdeck's `stitch` skill pack. This skill finds the right one.

## 1. A pack skill is loaded: use it

| Task | Skill |
| --- | --- |
| Write a DESIGN.md from a Stitch project | `/stitch:design-md` |
| Turn Stitch designs into React components | `/stitch:react-components` |
| Create or edit a design | `/stitch:generate-design` |

## 2. Claude Code or Codex without the pack: offer to add it

Ask the user first. Adding the pack trusts Google's repository at one commit, and turning it on connects Google's server.

```bash
pan skills pack add stitch          # shows what the pack holds and what leaves the machine
pan skills set --pack stitch on     # new sessions load it
```

Only the user can give the API key. They type it into the `stitch` row under Skill packs on the Skills page, or into the
hidden prompt of `pan skills pack key stitch`. They create the key on
stitch.withgoogle.com, under API Keys in the settings there. Never ask for
the key in chat, never read it from a config file, and never put it on a command line or in a project file.

A running conversation loads the pack only after a restart, because the pack brings a server. `pan skills add self --pack stitch`
saves the choice for this conversation; then ask the user to restart it. You cannot restart your own conversation.

## 3. Any other harness: read the skill file

Other harnesses load no packs, but the files are on the machine once the pack is added:

```bash
pan skills pack list stitch --json --offline
```

Take `path` from the answer and read the file below it, then follow it:

- `plugins/stitch-utilities/skills/design-md/SKILL.md` for a DESIGN.md
- `plugins/stitch-build/skills/react-components/SKILL.md` for React components

`path` is null when the pack is not on the machine yet; `pan skills pack sync stitch` fetches it. These skills need the
Stitch server. If your harness has no `stitch` server, ask the user to export the HTML from Stitch and work from that.

## A server you set up by hand

A `stitch` server the user configured before keeps working while no key is saved in Overdeck. If Stitch refuses an old
project, the user opens it once on stitch.withgoogle.com, which upgrades it.
