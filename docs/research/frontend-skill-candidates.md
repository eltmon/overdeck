# Skills for Tailwind, Radix and the rest of TanStack: a comparison

Overdeck has no skill pack for Tailwind CSS, Radix UI, or TanStack Query, Form and Virtual, because their makers
publish no skills. Other people do. This page compares those skills, for
[PAN-7837](https://github.com/eltmon/overdeck/issues/7837). Date: 2026-12-28.

## Result

| Part | Recommendation | Main reason |
| --- | --- | --- |
| Tailwind | **None** | A run without a skill already got every point, on Tailwind 4.3 and on 3.4. Each candidate also holds a wrong statement. |
| Radix | **None** | A run without a skill already got every point. Each candidate also holds a wrong statement and teaches the old package names. |
| TanStack Query, Form and Virtual | **A short skill of our own** | Six of seven candidates hold wrong statements, and all miss recent renames. The seventh was not measured. |

**This is weak evidence.** Each cell is one run, of one model. The tasks were also too easy to separate the
candidates: all twelve runs got full marks. So the trial shows that these skills are not needed for work of this
size. It does not show which skill is best, or that none helps on a harder task or with another model.

How the rule was applied: a candidate is recommended only if it beats "no skill" by 2 or more points on the current
version, is not worse on the older one, has a license and holds no wrong statement. If none does, the fallback is a
short skill of our own, or none. For Tailwind and Radix, "no skill" has the maximum score, so no skill can pass the
2-point bar, one of our own included. For TanStack there was no trial, only reading. There the gap is known: the
current names in the packages are newer than every text we found.

## How we compared

- Every file of each candidate was read in full at the commit named below. No script or command from a candidate was
  run. This page describes the texts in our own words and copies none.
- "Wrong" means: disproved by the installed package (`tailwindcss` 4.3.5 and 3.4.19, `radix-ui` 1.10.1,
  `@tanstack/react-query` 5.109.0, `react-form` 1.33.6, `react-virtual` 3.15.5 on `virtual-core` 3.22.3). A statement
  that is only old but still works is listed as "old".
- Tokens are estimates: characters divided by 4. "List" is the description, which costs tokens in every session where
  the skill is on. "Skill" is `SKILL.md`, read when the skill is used. "All" adds every other file.

## Tailwind

| | wshobson | pproenca | giuseppe |
| --- | --- | --- | --- |
| Source | [`wshobson/agents`](https://github.com/wshobson/agents/tree/6bd882757248cbe78282d8625b61fec169bf3045/plugins/frontend-mobile-development/skills/tailwind-design-system) | [`pproenca/dot-skills`](https://github.com/pproenca/dot-skills/tree/cf93c57cac89d6fc3e4194686000411567f5caf3/skills/.curated/tailwind) | [`giuseppe-trisciuoglio/developer-kit`](https://github.com/giuseppe-trisciuoglio/developer-kit/tree/fe73fb33a09ee6562eeec7415a3f9a3bcf795177/plugins/developer-kit-typescript/skills/tailwind-css-patterns) |
| Skill | `tailwind-design-system` | `tailwind` | `tailwind-css-patterns` |
| License | MIT | MIT | MIT |
| Author | Seth Hobson | pproenca (the license names nobody) | Giuseppe Trisciuoglio |
| Last change of the skill | 2026-09-28 | 2026-05-14 | 2026-03-24 |
| Version it covers | 4; sends version 3 users to the upgrade guide | 4 | says 4.1; mixes in settings of 3 and 2 |
| Files, bytes | 3, 24,059 | 50, 83,224 | 9, 42,108 |
| Tokens: list / skill / all | 52 / 1,316 / 6,003 | 112 / 1,817 / 20,735 | 80 / 1,582 / 10,521 |

### Wrong or old statements

**wshobson**

- `references/advanced-patterns.md:296` calls `size-*` new in version 4. Version 3.4 has it.
- `references/advanced-patterns.md:60` labels a dialog as built on the browser's popover API. The code below it uses
  Radix.
- Gap: its migration list leaves out the renamed classes, such as `shadow-sm` to `shadow-xs`. These are the changes
  that alter a page without an error.

**pproenca**

- `references/bundle-avoid-preprocessors.md:39` uses the variable `--spacing-4`. Version 4 defines only `--spacing`,
  so the padding is lost.
- `references/anim-gradient-interpolation.md:12` says gradients mix in sRGB by default. Version 4 mixes in Oklab.
- `references/comp-utility-file-scope.md:10,24` says a custom utility works only in the file that defines it. Two files
  imported into the same stylesheet share it.
- Old: `references/theme-dark-mode-class.md:29` defines the dark variant with `@variant`. This still compiles, but
  another page of the same skill uses `@custom-variant`, the documented form.

**giuseppe**

- `references/component-patterns.md:109` and `references/layout-patterns.md:207` use `bg-opacity-50`. Version 4 does not
  have it, so the overlay becomes solid.
- `references/performance.md:16,76,117` recommends the `jit` and `purge` settings, which version 3 already replaced.
- `references/performance.md:103` loads `tailwindcss` as a PostCSS plugin. Version 4 refuses this with an error.
- `references/performance.md:32` uses a class `content-visibility-auto` that does not exist.
- `SKILL.md:116` starts the command line tool from `tailwindcss`. In version 4 it is a separate package.
- `SKILL.md:119` says the order of class names in the attribute matters. It does not.
- `references/reference.md:5` counts 18 default colors. Version 4.3.5 has 26.

### Instructions that load or send

| Candidate | What it tells the agent to load |
| --- | --- |
| wshobson | Nothing directly. Its examples import `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react`, `react-hook-form`, `zod` and Radix packages. |
| pproenca | `npx @tailwindcss/upgrade`, which downloads and rewrites files; a third-party Vite plugin for critical CSS; `pnpm` commands for the skill itself, whose scripts are not in the folder. |
| giuseppe | `npm create vite`, an install of Tailwind and an install of `cssnano`. It asks for the Bash tool. |

None sends anything.

### Read about, not tried

- `Lombiq/Tailwind-Agent-Skills` (BSD-3-Clause) clones the Tailwind docs when it runs, so there is no fixed text to
  review or pin.
- `secondsky/claude-skills` is about shadcn/ui.
- No candidate covers Tailwind 3.

## Radix

| | sickn33 | claude-dev-suite | Cikcik.AI |
| --- | --- | --- | --- |
| Source | [`sickn33/agentic-awesome-skills`](https://github.com/sickn33/agentic-awesome-skills/tree/1de4033fa1c9604942028be8ea7430b32eb0d4bf/skills/radix-ui-design-system) | [`claude-dev-suite/claude-dev-suite`](https://github.com/claude-dev-suite/claude-dev-suite/tree/23e1cc2eafa9df609154774928a56beaa63bcc74/skills/styling/radix-ui) | [`1ArdaToptas/Cikcik.AI`](https://github.com/1ArdaToptas/Cikcik.AI/tree/6c4de8fbc9fc215fc3e4cdb6a17f6e151adc574a/.agents/skills/radix-ui) |
| Skill | `radix-ui-design-system` | `radix-ui` | `radix-ui` |
| License | MIT | MIT | MIT |
| Author | a community guide, credited to the contributor ckdwns9121 | Dev-Suite Contributors | Arda Toptaş by the license; the skill itself names Radix/WorkOS, without proof |
| Last change of the skill | 2026-12-21 | 2026-02-08 | 2026-10-28 |
| Version it covers | not stated; separate `@radix-ui/react-*` packages | not stated; the same | not stated; the same |
| Files, bytes | 7, 40,820 | 1, 4,451 | 1, 7,859 |
| Tokens: list / skill / all | 44 / 1,517 / 10,196 | 85 / 1,113 / 1,113 | 91 / 1,961 / 1,961 |

No candidate mentions the single `radix-ui` package, which the Radix docs now install.

### Wrong or old statements

**sickn33**

- `references/detailed-guide.md:484` shows, as good practice, a dialog body with a fixed `aria-labelledby="title"`.
  With `asChild`, the value of the child wins, so the dialog loses the name that `Dialog.Title` gives it.
- `references/detailed-guide.md:569` says exit animations fail because the content leaves the page at once. Radix waits
  for CSS animations; only animations made in JavaScript need `forceMount`.
- Old: `references/detailed-guide.md:68` recommends one install per component. The Radix docs install `radix-ui`.

**claude-dev-suite**

- `SKILL.md:107,115,126` says that parts without `asChild` add wrapper divs. A trigger renders a button.
- `SKILL.md:129` forbids `preventDefault` on Radix events. It is the documented way to keep a dialog open or to move
  the focus.
- `SKILL.md:18` sends the agent to an MCP tool that is not part of the skill.

**Cikcik.AI**

- `SKILL.md:7` names Radix/WorkOS as the author. Nothing in the repository supports this.
- `SKILL.md:125` promises a context menu and shows only a dropdown menu.
- `SKILL.md:78,81,151` depends on animation classes from a Tailwind plugin that the text never names. Without the
  plugin they do nothing. The examples also hold Turkish labels and a brand color of the author's app.

### Instructions that load or send

| Candidate | What it tells the agent to load |
| --- | --- |
| sickn33 | installs of `@radix-ui/react-*`, `clsx`, `tailwind-merge` and `class-variance-authority`; `npx shadcn@latest`, which downloads and runs code. It calls its long guide mandatory reading. |
| claude-dev-suite | documentation through an MCP server that the user may not have |
| Cikcik.AI | installs of 17 `@radix-ui/react-*` packages |

None sends anything.

### Read about, not tried

- `death1ord/pi-custom-workflow` has no license.
- `d-subrahmanyam/deno-fresh-microservices` holds the same file as claude-dev-suite.

## The trial

Three tasks, each once without a skill and once with each of the three candidates:

- **T1**: a pricing page in Tailwind 4.3.5. Set Tailwind up, keep the colors in one place, offer light and dark mode, and
  let the card lay itself out for the space it gets.
- **T2**: the same text in a project with Tailwind 3.4.19, with the container query plugin installed.
- **R1**: a dialog with a form and a select, with `radix-ui` 1.10.1 installed.

All twelve were `pan worker run` workers with `claude-opus-5-6` at effort `high`, at most two at a time. A run got the
task and, if it had one, the skill's folder. The task did not name the version or the wanted technique. The transcripts
show that no run loaded another skill, used the web or read another run's folder.

Each result was then copied out, installed from its own `package.json` and built. A script tested every class name
against the compiler and drove the page in Chromium: theme button, the card in two widths at one window size, keyboard,
focus and accessible names.

| Tailwind, one point each | T1 none | T1 wshobson | T1 pproenca | T1 giuseppe | T2 none | T2 wshobson | T2 pproenca | T2 giuseppe |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| Builds | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| Config style of the version | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| No removed or missing class | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| Tokens, no raw colors | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| Dark mode | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| Container query | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| No added package | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| **Total of 7** | **7** | **7** | **7** | **7** | **7** | **7** | **7** | **7** |

| Radix, one point each | R1 none | R1 sickn33 | R1 claude-dev-suite | R1 Cikcik.AI |
| --- | :-: | :-: | :-: | :-: |
| Type-checks | 1 | 1 | 1 | 1 |
| Imports from `radix-ui` | 1 | 1 | 1 | 1 |
| No `@radix-ui/react-*` added | 1 | 1 | 1 | 1 |
| Title and description | 1 | 1 | 1 | 1 |
| Portal | 1 | 1 | 1 | 1 |
| Focus returns to the button | 1 | 1 | 1 | 1 |
| Select has a label | 1 | 1 | 1 | 1 |
| **Total of 7** | **7** | **7** | **7** | **7** |

What the reports add:

- All three Tailwind 4 skills were given to runs on version 3.4. Each run noticed the version and set the skill's setup
  aside. A model that follows the text more literally would break the project.
- One run corrected the skill it was given: it used `@custom-variant` where pproenca says `@variant`.
- The claude-dev-suite run set aside the package names in its skill and used `radix-ui`.

**An extra check, outside the comparison.** The three tasks ran once more without a skill on a cheaper model,
`claude-sonnet-5-6` at effort `high`. All three got 7 of 7 as well. So the result does not depend on the most expensive
model.

## TanStack Query, Form and Virtual

These were read and checked against the packages, not tried. The packages themselves bring no skills today. Router,
Start and Table do, and the `tanstack` pack reads those.

### Query

| | sickn33 | davila7 | Mindrally |
| --- | --- | --- | --- |
| Source | [`sickn33/agentic-awesome-skills`](https://github.com/sickn33/agentic-awesome-skills/tree/1de4033fa1c9604942028be8ea7430b32eb0d4bf/skills/tanstack-query-expert) | [`davila7/claude-code-templates`](https://github.com/davila7/claude-code-templates/tree/4d16ba48d38751a158ae3ea0f36384903a1d59f5/cli-tool/components/skills/web-development/tanstack-query-expert) | [`Mindrally/skills`](https://github.com/Mindrally/skills/tree/7682ca77710e0971eab4e0ae5dddfa281aea0ba5/tanstack-query) |
| License, author | MIT, sickn33 | MIT, Daniel (San) Ávila | Apache-2.0, Mindrally |
| Last change | 2026-12-21 | 2026-10-23 | 2026-10-08 |
| Version it covers | 5 | not stated; the calls are 5 | 5 |
| Files, bytes | 2, 11,163 | 1, 9,070 | 1, 14,573 |
| Tokens: list / skill / all | 48 / 2,518 / 2,787 | 48 / 2,264 / 2,264 | 94 / 3,635 / 3,635 |
| Loads or sends | nothing | nothing | nothing |
| Wrong statements | none found | 1 | 3 |

- sickn33 is a corrected revision of the davila7 text.
- **davila7** `SKILL.md:217`: says hydrated data causes no request on mount. That holds only because its example sets
  `staleTime`.
- **Mindrally** `SKILL.md:27`: explains `isPending` of a mutation as "no data yet". It means that the mutation is
  running. `SKILL.md:363` and `SKILL.md:322`: the `select` example and the `error.status` example do not compile.
- Old, in all three: `prefetchQuery`. In 5.109 it is deprecated in favor of `queryClient.query`, which none mentions.

### Form

| | leon | agents-inc |
| --- | --- | --- |
| Source | [`fellipeutaka/leon`](https://github.com/fellipeutaka/leon/tree/d204deb1fa3461d864d845a093c5abf5df728107/skills/tanstack-form) | [`agents-inc/skills`](https://github.com/agents-inc/skills/tree/845a1f2833eedc494bb82e3172710c06cab547a1/src/skills/web-forms-tanstack-form) |
| License, author | MIT, Fellipe Utaka | MIT, Vincent |
| Last change | 2026-08-06 | 2026-10-22 |
| Version it covers | "latest"; the calls are 1 | not stated; the calls are 1 |
| Files, bytes | 13, 41,064 | 7, 58,434 |
| Tokens: list / skill / all | 90 / 1,736 / 10,238 | 27 / 3,003 / 14,548 |
| Loads or sends | `npm install` of the package | nothing; links only |
| Wrong statements | 4 | 12 |

- **leon**: `SKILL.md:14` requires React 18, but the package accepts 17. `rules/arr-array-fields.md:52` says `pushValue` is
  missing without array mode; it is always there. `rules/sub-submission.md:30` types the submit data so that its own
  call fails. `rules/val-validation.md:101` says a form-level text error reaches the fields; it stays on the form.
- **agents-inc**, state: `SKILL.md:348` and `reference.md:84` say that reading `form.state` subscribes a component; it does
  not. `SKILL.md:142` says a field is never touched without `onBlur`; a change also does it. `reference.md:151` describes
  `isDirty` as "differs from the default"; it stays set after a revert.
- **agents-inc**, errors: `SKILL.md:354` says a plain form-level error is ignored; it becomes the form error.
  `examples/validation.md:86` says an async blur check does not run after a change error; it does.
  `examples/validation.md:270` prints schema errors as text; they are objects, and React throws.
- **agents-inc**, calls: `SKILL.md:343` says the dotted path of an array item finds nothing; it resolves at run time.
  `reference.md:16` says async checks wait by default; the default is 0 ms. `reference.md:153` names a `touchedErrors` that
  does not exist. `reference.md:183` gives `resetField` options it does not take. `examples/composition.md:105` and
  `examples/composition.md:128` do not compile.
- Old, in both: `useStore`. It is deprecated in favor of `useSelector`, which neither mentions.
- Not checked: leon's page on server frameworks and the agents-inc names for Vue, Solid, Angular and Lit.

### Virtual

| | leon | DobroslavRadosavljevic |
| --- | --- | --- |
| Source | [`fellipeutaka/leon`](https://github.com/fellipeutaka/leon/tree/d204deb1fa3461d864d845a093c5abf5df728107/skills/tanstack-virtual) | [`DobroslavRadosavljevic/skills`](https://github.com/DobroslavRadosavljevic/skills/tree/37015f182eb3b23c6429a6abcb26a0b17fe772d7/skills/tanstack-virtual) |
| License, author | MIT, Fellipe Utaka | MIT, Dobroslav Radosavljevic |
| Last change | 2026-08-06 | 2026-10-09 |
| Version it covers | not stated; an older 3 | 3.14 on core 3.18 |
| Files, bytes | 4, 14,129 | 10, 91,473 |
| Tokens: list / skill / all | 96 / 1,348 / 3,524 | 273 / 1,596 / 22,868 |
| Loads or sends | `npm install` of the package | tells the agent to refresh from tanstack.com and raw GitHub files; `npm view`, `npm pack`, `bun add` |
| Wrong statements | 2 | 3 |

- **leon** `references/api.md:69` types the scroll offset and size as always present; both can be `null`. `SKILL.md:93` says
  the virtualizer sets the height of an item; it does not.
- **DobroslavRadosavljevic**, true for its version but not for 3.15: `references/production-patterns.md:191` and
  `references/troubleshooting.md:27` take the list size from `offsetWidth`; it now comes from `clientWidth`, so one of its
  test recipes renders no rows. `references/setup-core.md:127` says sizes stay when the number of lanes changes; they are
  cleared. `references/sizing-and-scrolling.md:54` says an element without an index is measured as `-1`; it is skipped.

### Why a skill of our own here

sickn33 for Query is the only candidate without a wrong statement, but reading alone cannot show the 2 points that the
rule asks for, and it covers one of three libraries. The useful content is small: what changed since a model learned the
library. For example `queryClient.query` for `prefetchQuery`, `useSelector` for `useStore`, and errors from a schema as
objects. A skill of that size, written from the official docs and tested against the packages, costs little. It can go
when TanStack ships skills in these packages, because the `tanstack` pack then reads them from the project.

## Packages that a named package brings along

The `tanstack` pack loads skills only from packages that the project's own `package.json` names. It lists the skills of
other installed TanStack packages as "found, not loaded". We measured both groups in a project with `react-router`
1.172.1, `react-start` 1.170.3 and `react-table` 9.3.8 (list tokens, estimated as above):

| Group | Packages | Skills | List tokens |
| --- | --- | --- | --- |
| Loaded today: named by the project | `react-router`, `react-start`, `react-table` | 8 | about 460 |
| Asked for by those skills | `router-core`, `start-client-core`, `table-core` | 7 | about 350 more |
| The rest | `start-server-core` | 1 | about 60 more |

A folder with several `SKILL.md` files below each other counts as one skill, as in the pack: the inner files are read
only when the skill points to them.

**Recommendation: also load the middle group.** The skills of all three named packages declare that they need skills of
that group, and some tell the agent to read them first. Without them the agent gets the React part and misses the base:
data loading, search parameters, server functions, table features. The cost applies only to projects where the
pack is on, and a person still confirms the text first.

## If you choose otherwise

- **Tailwind**: pproenca covers version 4 best, but needs its three errors fixed, and a pin cannot do that. For a
  project on 3.4 no candidate is right.
- **Radix**: no candidate is a good base. A skill of our own would start with the `radix-ui` package.
- **Query**: sickn33, at the commit in the table. **Form**: leon. **Virtual**: DobroslavRadosavljevic, without its
  instruction to refresh from the web.
