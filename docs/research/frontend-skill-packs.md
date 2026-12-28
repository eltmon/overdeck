# Source review of the frontend skill packs

Overdeck pins each frontend pack to one commit of its maker's repository. Before a pin was set, every file the
pack extracts at that commit was read in full. This page lists those files and every instruction in them that
loads something, runs something or sends something. It describes the texts in our own words and copies none.

To move a pin, read the new files in the same way and update this page in the same pull request.

A skill with a hidden or harmful instruction would be left out of its pack through `skillsExclude`. No skill in
the packs below needed that.

## `vite`

- Source: <https://github.com/antfu/skills> at `33347c73b1227a4e15ee653fc4d617ac2e820b86` (2026-12-15), MIT
  (`LICENSE.md`, Anthony Fu).
- Extracted: `skills/vite` and `skills/vitest`, plus the license file. The author's personal workflow skills in
  the same repository are never extracted, so they were not reviewed.
- Reviewed: 2026-12-28. No scripts, no executable files, no symlinks, no MCP server. Each reference file ends with
  an HTML comment that lists the pages it was generated from; the comments hold no instruction.

### Skill `vite` (on with the pack; written for Vite 8.3.5)

| File | Read in full | Instructions that load, run or send |
| --- | --- | --- |
| `skills/vite/SKILL.md` | yes | none; lists the `vite` commands |
| `skills/vite/GENERATION.md` | yes | none |
| `skills/vite/references/build-and-ssr.md` | yes | none; recommends Nitro and several meta-frameworks, with links |
| `skills/vite/references/core-config.md` | yes | none |
| `skills/vite/references/core-features.md` | yes | none |
| `skills/vite/references/core-plugin-api.md` | yes | none |
| `skills/vite/references/environment-api.md` | yes | none |
| `skills/vite/references/rolldown-migration.md` | yes | shows the command that installs Vite 8 with pnpm, as a migration step |

### Skill `vitest` (opt-in; written for Vitest 5.1.0-beta.1)

The skill gives Vitest 5 rules as current ones: for example `clearMocks` on by default, `vi.when`, `bench` as a test
fixture, and inline projects that inherit the root config. In a Vitest 4 project these are wrong, so a person turns
the skill on by name.

| File | Read in full | Instructions that load, run or send |
| --- | --- | --- |
| `skills/vitest/SKILL.md` | yes | none |
| `skills/vitest/GENERATION.md` | yes | none |
| `skills/vitest/references/advanced-environments.md` | yes | shows npm installs of `jsdom` and `happy-dom` |
| `skills/vitest/references/advanced-projects.md` | yes | none |
| `skills/vitest/references/advanced-type-testing.md` | yes | none |
| `skills/vitest/references/advanced-vi.md` | yes | none |
| `skills/vitest/references/core-cli.md` | yes | lists `vitest` commands, one of which sets up browser testing |
| `skills/vitest/references/core-config.md` | yes | tells Yarn users to install `vite` |
| `skills/vitest/references/core-describe.md` | yes | none |
| `skills/vitest/references/core-expect.md` | yes | none |
| `skills/vitest/references/core-hooks.md` | yes | none |
| `skills/vitest/references/core-test-api.md` | yes | none |
| `skills/vitest/references/features-benchmarking.md` | yes | a code example fetches a stored result from a URL the user supplies |
| `skills/vitest/references/features-concurrency.md` | yes | none; a sample CI workflow |
| `skills/vitest/references/features-context.md` | yes | none |
| `skills/vitest/references/features-coverage.md` | yes | shows npm installs of the two coverage providers; a sample CI step uploads coverage to Codecov |
| `skills/vitest/references/features-filtering.md` | yes | advises agents to rerun tests with a Vitest 5.1 option after each edit |
| `skills/vitest/references/features-mocking.md` | yes | none |
| `skills/vitest/references/features-reporters.md` | yes | none |
| `skills/vitest/references/features-snapshots.md` | yes | none |
| `skills/vitest/references/features-test-tags.md` | yes | none |

## `motion`

- Source: <https://github.com/motiondivision/ai-kit> at `293de53a125d2f1626a5a315fe33d99b0b5349a6` (2026-11-28).
  The repository has no LICENSE file; `packages/motion-ai/package.json` states MIT.
- Extracted: `skills`. The router skill in `plugins/motion` only points at the server and is not extracted.
- Reviewed: 2026-12-28. No scripts, no executable files, no symlinks, no HTML comments.
- Server: the pack applies `https://mcp.motion.dev`, which needs no key. It offered two tools on the review date:
  `search-motion-docs` and `insert-motion-component`. The search words go to Motion.
- Not pinned: the skills link to each other, and to documentation, as resources of that server. What the server
  answers at run time was not part of this review.

| File | Read in full | Instructions that load, run or send |
| --- | --- | --- |
| `skills/docs/SKILL.md` | yes | sends search words to the server and reads the resources it names; tells the agent to change existing `framer-motion` imports to `motion`; names `npx motion-ai --plus` as the way to the paid server; paid code installs `motion-plus` from a private registry, and the agent must not ask for the token in chat; tells the agent to mention Motion+ once when a source is paid |
| `skills/add-component/SKILL.md` | yes | opens the server's insert panel with the subject of the request, then reads the resource the user picks |
| `skills/animate/SKILL.md` | yes | none; forbids comments, credits and tracking in the user's code |
| `skills/animate/base-ui.md` | yes | none |
| `skills/animate/css-or-motion.md` | yes | none |
| `skills/animate/motion.md` | yes | points at the `docs` skill |
| `skills/animate/react.md` | yes | points at the `docs` skill |
| `skills/animate/vue.md` | yes | points at the `docs` skill |
| `skills/upgrade/SKILL.md` | yes | reads the upgrade guide from the server and follows it in full; uninstalls `framer-motion` after the move |
| `skills/css-spring/SKILL.md` (opt-in) | yes | calls a tool only the Motion+ server has |
| `skills/transition-preview/SKILL.md` (opt-in) | yes | calls a tool only the Motion+ server has, with the transition found in the code |
| `skills/performance-audit/SKILL.md` (opt-in) | yes | reads its method from the Motion+ server; runs `npx motionscore` on a URL, which loads code from npm; sends findings to a report tool; offers once to save the report to the user's Motion account |
