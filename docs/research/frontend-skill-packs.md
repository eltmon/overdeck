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

## `stitch`

- Source: <https://github.com/google-labs-code/stitch-skills> at `5f0a59a4b58fd4e1eac60b95447bfb8005412902`
  (2026-12-21), Apache-2.0.
- Extracted: `plugins`, plus the license file: 16 skills in three plugins.
- Reviewed: 2026-12-28, by two agents that each read their half in full. No hidden text, no invisible characters, no
  obfuscated code. The scripts were read, not run.
- Server: the pack applies `https://stitch.googleapis.com/mcp/v2` with the header `X-Goog-Api-Key`. No reviewed file
  names a tool that deletes a project; several overwrite designs.
- Key: Overdeck adds it to the server entry at launch. It is not in the agent's environment, so the scripts below that
  want `STITCH_API_KEY` or `--api-key` do not get it from Overdeck.
- Not pinned: every install a skill names (`npx tsx`, `puppeteer`, `npx serve`, `shadcn@latest`, `create vite@latest`,
  `create video@latest`) takes the version of the day. Only the two lock files for `@swc/core` pin one.
- `allowed-tools` in the skills lists the shell. Whether that skips a permission question depends on the harness.

### Plugin `stitch-design` (paths below `plugins/stitch-design/`)

| File | Read in full | Instructions that load, run or send |
| --- | --- | --- |
| `plugin.json`, `.codex-plugin/plugin.json`, `assets/logo.svg` | yes | none |
| `skills/generate-design/SKILL.md` | yes | sends prompts, images and screen references to Stitch; downloads generated screens; creates a project when none fits |
| `skills/generate-design/examples/enhanced-prompt.md`, `references/design-mappings.md`, `references/prompt-keywords.md` | yes | none |
| `skills/manage-design-system/SKILL.md` | yes | sends DESIGN.md to Stitch after a confirmation; for the older API it runs the upload script with the key as an argument |
| `skills/manage-design-system/reference/tool-schema.md` | yes | the same script call |
| `skills/manage-design-system/examples/metadata.json` | yes | none |
| `skills/code-to-design/SKILL.md` | yes | chains the capture, DESIGN.md and upload steps; sends the captured page to Stitch without waiting for a check; names the upload script with the key as an argument |
| `skills/extract-design-md/SKILL.md` | yes | installs `puppeteer` in a temporary directory when it is missing; opens the URL the user gives in headless Chrome |
| `skills/extract-design-md/scripts/extract-live-url.mjs` | yes | opens that URL; starts Chrome again without its sandbox when the sandbox fails |
| `skills/extract-design-md/tests/extract-live-url.test.mjs`, `examples/DESIGN.md`, `references/angular.md`, `references/plain-css.md`, `references/react-tailwind.md`, `references/svelte.md`, `references/vue.md` | yes | none |
| `skills/extract-static-html/SKILL.md` | yes | starts the project's dev server; runs the scripts below through `npx tsx`; shows a global install of `puppeteer`; suggests a login script with credentials in a file |
| `skills/extract-static-html/scripts/snapshot.ts` | yes | opens the page in Chrome, also signed in, and saves its content; runs a login script the caller names |
| `skills/extract-static-html/scripts/extract_inline_html.ts` | yes | fetches remote images named in the source; the page it writes loads Tailwind from its CDN |
| `skills/extract-static-html/scripts/snapshot_security.ts` | yes | the browser start, with the same retry without a sandbox |
| `skills/extract-static-html/scripts/post_process.ts`, `frame_policy.ts`, `html_serialize.ts` | yes | none |
| `skills/extract-static-html/tests/frame-policy.test.mjs`, `html-serialize.test.mjs`, `post-process.test.mjs`, `snapshot-security.test.mjs` | yes | none |
| `skills/upload-to-stitch/SKILL.md` (opt-in) | yes | looks for the Stitch key in the config files of several agent harnesses and passes it to a Python script as an argument; sends images, HTML and Markdown files to Stitch |
| `skills/upload-to-stitch/scripts/upload_to_stitch.py` | yes | sends one file to Stitch, only over https, only to Google's Stitch hosts, and follows no redirect |
| `skills/upload-to-stitch/tests/upload-to-stitch.test.mjs`, `upload-to-stitch-security.test.mjs` | yes | run the script against a server on the same machine |

### Plugin `stitch-utilities` (paths below `plugins/stitch-utilities/`)

| File | Read in full | Instructions that load, run or send |
| --- | --- | --- |
| `plugin.json`, `.codex-plugin/plugin.json`, `assets/logo.svg` | yes | none |
| `skills/design-md/SKILL.md` | yes | reads screens from Stitch and Google's prompting guide from the web |
| `skills/enhance-prompt/SKILL.md` | yes | points to the same guide and lets it overrule the skill |
| `skills/design-md/README.md`, `skills/enhance-prompt/README.md`, `skills/stitch-loop/README.md` | yes | an install command for people, without a version |
| `skills/design-md/examples/DESIGN.md`, `skills/enhance-prompt/references/KEYWORDS.md`, `skills/site-md/SKILL.md` | yes | none |
| `skills/taste-design/SKILL.md`, `skills/taste-design/resources/DESIGN.md` | yes | none; recommends placeholder images from a public site |
| `skills/stitch-loop/SKILL.md` (opt-in) | yes | builds one page a run, writes the next task itself and has no stop condition; serves the site with `npx serve`; sends its prompts to Stitch |
| `skills/stitch-loop/examples/SITE.md`, `examples/next-prompt.md`, `resources/baton-schema.md`, `resources/site-template.md` | yes | the first repeats the instruction to keep the loop going |

### Plugin `stitch-build` (paths below `plugins/stitch-build/`)

| File | Read in full | Instructions that load, run or send |
| --- | --- | --- |
| `plugin.json`, `.codex-plugin/plugin.json`, `assets/logo.svg` | yes | none |
| `skills/react-components/SKILL.md` | yes | reads designs from Stitch; `npm install`; optional download script; runs its validator and the dev server after asking; changes its own style guide file |
| `skills/react-native/SKILL.md` | yes | the same for React Native |
| `skills/react-components/scripts/fetch-stitch.sh`, `skills/react-native/scripts/fetch-stitch.sh`, `skills/remotion/scripts/download-stitch-asset.sh` | yes | download any https URL to any path the caller gives; send `STITCH_API_KEY`, when it is set, only to Google's Stitch hosts, as an argument of `curl` |
| `skills/react-components/scripts/validate.js`, `skills/react-native/scripts/validate.js` | yes | parse one local file with `@swc/core` |
| `skills/react-components/package.json`, `package-lock.json`; `skills/react-native/package.json`, `package-lock.json` | yes | `@swc/core` from the npm registry, with its install script |
| `skills/react-components/test/call-arguments.test.js`, `classname-conditions.test.js`, `classname-expressions.test.js`, `props-type-alias.test.js`; `skills/react-native/test/call-arguments.test.js`, `intrinsic-elements.test.js`, `props-type-alias.test.js` | yes | run the validator on temporary files |
| `skills/react-components/tests/fetch-stitch.test.mjs` | yes | runs the download scripts with a stand-in for `curl` |
| `skills/react-components/resources/stitch-api-reference.md` | yes | describes the read calls to Stitch |
| `skills/react-components/resources/architecture-checklist.md`, `component-template.tsx`, `style-guide.json`, `examples/gold-standard-card.tsx`; `skills/react-native/resources/architecture-checklist.md`, `component-template.tsx`, `examples/gold-standard-card.tsx` | yes | none |
| `skills/react-vite-dashboard/SKILL.md` | yes | creates a Vite project with the newest version; reads designs from Stitch; runs `npx @google/design.md` |
| `skills/react-components/README.md`, `skills/react-native/README.md`, `skills/react-vite-dashboard/README.md`, `skills/remotion/README.md` | yes | an install command for people, without a version |
| `skills/remotion/SKILL.md` (opt-in) | yes | creates a Remotion project, installs packages and points to Remotion's own skills; reads designs from Stitch; renders a video |
| `skills/remotion/resources/composition-checklist.md` | yes | the project's own build commands |
| `skills/remotion/resources/screen-slide-template.tsx`, `examples/WalkthroughComposition.tsx`, `examples/screens.json` | yes | none |
| `skills/shadcn-ui/SKILL.md`, `skills/shadcn-ui/README.md` (opt-in) | yes | run `npx shadcn@latest`, partly without a question; send component names to its registry |
| `skills/shadcn-ui/scripts/verify-setup.sh` | yes | reads project files; a prepared path in `components.json` could make it load a file of that project |
| `skills/shadcn-ui/resources/component-catalog.md`, `setup-guide.md`, `customization-guide.md`, `migration-guide.md` | yes | install commands for shadcn, Tailwind and form libraries; one example loads Google Fonts |
| `skills/shadcn-ui/examples/auth-layout.tsx`, `data-table.tsx`, `form-pattern.tsx` | yes | install commands in comments |
| `skills/shadcn-ui/tests/tailwind-v4.test.mjs` | yes | runs `verify-setup.sh` in temporary projects |
