---
name: pan-skills
description: "pan skills — turn skills and skill packs on or off, and add known skill packs when a requested skill is missing: the video group (Remotion, HyperFrames, OpenMontage, video-use), the frontend group (Vite, Motion, Stitch), pstack, tstack, atlassian, sageox, gstack, mattpocock, deft"
triggers:
  - skill is missing
  - skill not installed
  - add the video skills
  - install remotion or hyperframes skills
  - add a skill pack
allowed-tools:
  - Bash
  - Read
---

# Skills and skill packs

`pan skills` lists skills, turns skills and skill packs on or off at the global, project or issue level, and manages skill packs: git repositories of skills that Overdeck pins to a trusted commit.

## When a skill you need is missing

If the user asks for a skill that is not in your skill list, do not say it does not exist until you have checked the skill packs. Check in this order:

1. **A pack that is added but off.** The skill may be in a pack added on this machine that this session did not load. Run `pan skills list` (each pack skill shows as `pack/skill` with on or off), or call the `list_skill_packs` MCP tool with the skill name as `query`. A managed Claude Code or Codex session also starts with a "Skills you can load" list of these skills. In a conversation, load the pack with `pan skills add self --pack <id>` (or the `add_skills` tool). Other agents cannot load packs: tell the user which pack holds the skill; it loads at the next launch once it is turned on.
2. **A custom pack.** A pack added from any git url (not a known pack, for example `impeccable`) shows in `list_skill_packs` with `known: false` and in `pan skills list`. It never appears under "Known packs not added".
3. **A known pack that is not added** (for example `hyperframes`, `remotion`, `media-use` or `video-use`). Run:

   ```bash
   pan skills pack list --offline
   ```

   It prints "Known packs not added" with the exact command that adds each one, and each pack group's members that are not added. Tell the user which pack holds the skill and offer to add it. After they agree, run the command. Adding a pack trusts a pinned commit and turns nothing on.

## Known packs

| Pack | Author | What it holds | Default ref pinned | Group |
| --- | --- | --- | --- | --- |
| `remotion` | Remotion | Remotion video skills | yes | `video` |
| `hyperframes` | HeyGen | HyperFrames (HTML-to-video) skills, including media-use and figma | yes | `video` |
| `openmontage` | OpenMontage | OpenMontage video production and provider skills | yes | `video` |
| `video-use` | Browser Use | video-use editing skill (transcribes with ElevenLabs Scribe) | yes | `video` |
| `vite` | Anthony Fu | Vite skill for Vite 8; the `vitest` skill is opt-in because it is wrong for Vitest 4 | yes | `frontend` |
| `motion` | Motion | Motion (formerly Framer Motion) animation skills with the free Motion documentation server; three skills that need Motion+ are opt-in | yes | `frontend` |
| `stitch` | Google Labs | Stitch design skills with Google's Stitch server; needs an API key, which a person saves with `pan skills pack key stitch` or on the Skills page | yes | `frontend` |
| `tanstack` | TanStack | Skills from the TanStack packages the project has installed (Router, Start, Table, DB, AI; Query, Form and Virtual ship none); a person confirms the text per project | no: `pan skills pack add tanstack --project <key>` | `frontend` |
| `pstack` | poteto | pstack workflow skills (Claude Code build) | yes | none |
| `tstack` | Theo Browne | tstack PR workflow skills (file, modernize, catch up, PR comments; opt-in skills open, watch or merge PRs) | yes | none |
| `atlassian` | Atlassian | Atlassian Rovo MCP plugin skills for Jira and Confluence | yes | none |
| `sageox` | SageOx | SageOx session recording skills; adding it builds `ox` | yes | none |
| `gstack` | Garry Tan | gstack skills and runtime; adding it runs its setup | no | none |
| `mattpocock` | Matt Pocock | Matt Pocock's skills | no | none |
| `deft` | deftai | Deft Directive skills (read-only) | no | none |

When the user names a pack by its author or another name (for example "poteto's skills"), the `list_skill_packs` MCP tool takes a `query` and returns the matching packs with their skill ids: `query: "poteto"` returns `pstack`.

The `video` group is `remotion`, `hyperframes`, `openmontage` and `video-use`. The `frontend` group is `vite`, `motion`, `stitch` and `tanstack`. Tailwind and Radix have no pack yet; `pan skills pack list` and `list_skill_packs` say so. Operators can add groups in `~/.overdeck/config.yaml` under `skills.pack_groups`.

## Add, enable, load

1. **Add** the pack (registers the pinned commit):

   ```bash
   pan skills pack add --group video --yes
   pan skills pack add remotion --yes
   ```

2. **Enable** it (global; add `--project <key>` for one project):

   ```bash
   pan skills set --group video on
   pan skills set --pack remotion on
   ```

3. **Load** it into this running conversation:

   ```bash
   pan skills add self --pack remotion --pack hyperframes --pack openmontage --pack video-use
   ```

`mattpocock`, `deft` and `gstack` need a ref: `pan skills pack add gstack --ref <ref>`. Adding `sageox` builds `ox` and adding `gstack` runs its setup, so both can take minutes. A managed agent can also use the `add_skills` tool for step 3; its `packs` (like `pan skills add --pack`) also accepts a pack alias or author without spaces, such as `poteto` for `pstack`. A managed agent can do steps 1 and 2 with the MCP tools `list_skill_packs`, `preview_skill_pack`, `add_skill_pack` and `set_skill_pack`. The operator can add the same packs from the dashboard: Skills page, then Available packs, then **Add…**.

## Other commands

```bash
pan skills list
pan skills set grilling on
pan skills set --pack remotion off
pan skills pack update remotion
pan skills pack remove remotion
pan skills pack sync remotion
```
