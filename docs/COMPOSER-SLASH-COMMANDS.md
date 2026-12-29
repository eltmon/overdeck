# Composer slash-command autocomplete

The dashboard composer derives its `pan` command suggestions from the same Commander registry as the CLI. Do not add a second hand-maintained command list to the frontend.

## Generation pipeline

```text
Commander registrations in src/cli/index.ts, src/cli/command-groups.ts and src/cli/commands/**
  → pan admin commands --json
  → scripts/generate-slash-commands.mjs
       + scripts/slash-commands-curation.json
  → packages/contracts/src/composer-commands.generated.ts
  ├─→ server: policy overlay, parser/router, and GET /api/commands
  └─→ frontend: slashCommands.ts autocomplete adapter
  → scripts/lint-slash-commands.sh (drift-gates the contracts manifest; run by npm run lint)
```

`pan admin commands --json` recursively reports visible command paths, aliases, descriptions, positional arguments, options, and whether each command has visible children. Hidden commands, hidden options, and Commander's implicit `help` entries are excluded by `src/cli/command-introspection.ts`.

The generator writes one deterministic committed contracts module containing every visible command, its complete syntax metadata, category, and curated autocomplete variants. That one generated output feeds two consumers: the server combines it with the explicit policy overlay for parsing, execution, and `GET /api/commands`; the frontend adapter derives the **Overdeck** autocomplete group from the same data without maintaining another command list or importing the CLI entrypoint. The generated file has no timestamp, so two runs against the same CLI registry produce identical bytes.

Regenerate after changing CLI commands or the overlay:

```bash
npm run build:cli
npm run generate:slash-commands
```

Never edit `composer-commands.generated.ts` by hand. `scripts/lint-slash-commands.sh` regenerates it to a temporary file and fails when the committed module differs, with the command needed to repair the drift. This follows the sibling CLI drift-gate pattern in `scripts/lint-skills.sh`.

## Choosing the right curation mechanism

Use the narrowest source that owns the behavior:

- Add a **static entry** in `src/dashboard/frontend/src/components/chat/slashCommands.ts` only when it is not a `pan` CLI command. The AI CLI entries such as `/model` and the dashboard-intercepted `/handoff` live there. The `/pan` entry is also static: it lists commands and is not a CLI command (the registry excludes Commander's `help`).
- Add an **extra** to `scripts/slash-commands-curation.json` for a useful flag variant that cannot be inferred from positional command metadata, such as `pan show --cv`.
- Add a **deny prefix** to the same overlay only when a visible CLI command must deliberately stay out of the composer. The deny list ships empty; exclusions must be explicit and reviewable.
- Add an **insert override** only when preserving an established insertion affordance requires whitespace different from the argument-derived default. Keep the command path as the key so the generated entry remains unique.

Manifest categories are assigned in `scripts/slash-commands-curation.json`, with unmapped top-level verbs falling back to `CLI`. The API retains that domain metadata; the composer menu presents every generated entry under the single **Overdeck** group so it stays visually separate from active-harness-native commands.

## Routing order

Conversation and agent message endpoints validate the target and message first, then offer the exact text to the `/pan` router. A recognized portable command returns before native compaction, attachment rewriting, prompt-memory injection, FIFO/control-channel delivery, or tmux/PTY delivery can run. When the composer has pending uploads, it submits only the typed `/pan` command and leaves those attachments pending for a later prompt. Ordinary text and unprefixed `pan ...` continue through the existing harness-specific stages unchanged.

The parser rejects shell control syntax and returns typed errors for unknown commands, missing arguments, and unknown flags. An unknown command's error tells the operator to type `/pan` for the list. The policy overlay then selects captured, detached, UI, or terminal-only execution and applies single-use confirmation requirements before any executor starts.

Composer commands run only for the operator at the dashboard or the phone app, never for an access token without `admin`, an agent token, an OAuth client, a connector or an agent on a linked machine. The two message routes decide this from the request's credential and the scope the command needs (`src/dashboard/server/composer-command-authorization.ts`); a refused command, and any composer command from a caller that passes no decision, such as scheduled or queued delivery, answers HTTP 403 with code `composer-command-refused` and is neither run nor delivered as text (PAN-6231).

## Skills in the menu

The `/` menu lists the enabled skills after the commands, as `/<name>`, under every harness. What a picked skill inserts depends on the harness's `skillInvocation` capability (`packages/contracts/src/harness-capabilities.ts`):

| `skillInvocation` | Harnesses | Inserted text |
| --- | --- | --- |
| `slash` | `claude-code` | `/<name>` |
| `dollar` | `codex` | `$<name>` |
| `sentence` | `pi`, `ohmypi`, `opencode`, `grok`, `muse`, `acp`, `kimi-code`, `prime-agent` | `Use the <name> skill.` at the start of the message, `use the <name> skill` inside it |
| `null` | `antigravity` | none; the harness cannot run skills in Overdeck |

`packages/contracts/src/skill-invocation.ts` is the only place that builds these texts. The menu, the server and the matching of sent bubbles all use it.

**Conversion on send.** A message that starts with `/<name>` is converted on the server by `rewriteTypedSkill` (`src/lib/overdeck/typed-skill-invocation.ts`), so pasted, scheduled, queued, phone and Home messages are covered too. Only the leading token changes, after any uploaded-file lines, and only when that skill is enabled for the conversation. `/usr/bin`, a `/<name>` later in the text, an unknown name and the names the dashboard handles itself (`/pan`, `/pan-handoff`, `/handoff`) go out as typed. If the skill list cannot be read, the message goes out as typed. The transcript then holds the converted text, so `src/dashboard/frontend/src/lib/composerEchoes.ts` compares a sent bubble with every form from `sentSkillForms`.

**Greyed rows.** A skill the harness cannot run has a `disabledReason`, shown in place of its description. This applies to every skill when the form is `null`, and to a skill with `disable-model-invocation: true` when the form is `sentence`, because the model never sees such a skill. These rows appear only when the typed text matches their name, always after every row that can be picked. The arrow keys and Enter never reach them, and a click does nothing.

## Search order

`src/dashboard/frontend/src/components/chat/slashCommandFilter.ts` sorts the rows by where the typed text was found, over all groups:

| Rank | The typed text is |
| --- | --- |
| 0 | the whole name |
| 1 | the start of the name, as typed |
| 2 | the start of the name, when `-` and a space count as the same character |
| 3 | inside the name, as typed |
| 4 | inside the name, when `-` and a space count as the same character |
| 5 | in the description only; these rows stand last under **Found in the description** |

Rows of one rank keep the order of the full list. An empty filter shows the full list.

## No issue numbers in descriptions

People read these descriptions in the menu, and the search looks through them. An issue number there means nothing to a reader and makes false hits. `scripts/generate-slash-commands.mjs` therefore stops with exit code 1 when a command, a curated variant or a bundled skill (`sync-sources/skills/*/SKILL.md`) has one in its description, and names it. The pattern is in `scripts/lib/visible-descriptions.mjs`. `npm run lint:slash-commands` and `pan done` both run this check. Put the issue number in a code comment instead.

## Listing commands

`/pan`, `/pan help`, `/pan --help` and `/pan -h` return the command list as a captured result. The parser maps them to `COMPOSER_HELP_ENTRY` (`src/lib/composer-commands/parser.ts`), and the router answers it from `src/lib/composer-commands/help.ts` before any policy, confirmation or executor runs. The list shows the composer-runnable commands first, then every other top-level command under its manifest category, written as `pan <command>` because it runs in a terminal. It is built from the manifest and the policy overlay, so it never drifts from them and never spawns `pan --help`. `/pan help <verb>` is rejected; use `pan <verb> --help` in a terminal.

## No-loss rule

`src/dashboard/frontend/src/components/chat/__tests__/fixtures/slash-commands.pre-adapter.json` freezes the complete pre-adapter autocomplete surface. The no-loss audits map every unprefixed `pan` entry to its `/pan` equivalent, account for harness-native commands and all three handoff aliases, and require an explicit reason for any exclusion. The four-harness matrix separately proves that portable commands never call a delivery primitive while ordinary text still does. Update these audits only for an intentional, documented surface change; do not weaken them to make a refactor pass.

## Reloading from the composer

`/pan reload` starts the bundled reload CLI in a detached process. It uses the
running dashboard's working directory, independently of the conversation or issue
selected in the composer. The Activity feed reports build preparation, readiness,
restart, and completion or failure. The existing restart banner still requires
operator approval before the new build goes live.

The detached CLI owns progress reporting, so completion survives the dashboard
restart. Its stdout and stderr go to `~/.overdeck/logs/composer-reload-<id>.log`;
completion and failure activity details include at most the final 64 KiB. The
composer defaults the health timeout to 120 seconds and preserves explicit CLI
options. Terminal reloads keep their existing behavior.
