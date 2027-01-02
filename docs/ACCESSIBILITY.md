# Accessibility: what is checked, and how

Overdeck does not yet meet WCAG 2.2 AA. The checks here stop a pull request from making it worse (PAN-7927). Today's problems are written down in lists that may only get shorter.

## Lint

The ESLint step of `npm run lint`, and `npm run lint:changed`, check every `.tsx` file of `src/dashboard/frontend/src` except tests. The rules come from `eslint-plugin-jsx-a11y` and are set in `A11Y_RULES` of `eslint.config.js`.

| Rule (`jsx-a11y/…`) | What it refuses | WCAG |
| --- | --- | --- |
| `control-has-associated-label` | a button, link or other control without text or `aria-label`, such as an icon button | 4.1.2 |
| `label-has-associated-control` | a `<label>` that neither contains its field nor names it with `htmlFor` | 1.3.1, 3.3.2 |
| `alt-text` | an image without `alt`; a decorative image has `alt=""` | 1.1.1 |
| `iframe-has-title` | a frame without `title` | 4.1.2 |
| `heading-has-content` | an empty heading | 1.3.1 |
| `aria-props`, `aria-proptypes` | an `aria-*` attribute that does not exist, or a value that it does not take | 4.1.2 |
| `aria-role`, `aria-unsupported-elements` | a role that does not exist, or ARIA on an element such as `<meta>` | 4.1.2 |
| `role-has-required-aria-props`, `role-supports-aria-props` | a role without an attribute that it needs, or with one that it does not know | 4.1.2 |

Three things the rules do not see:

- **A `title` alone** counts as no name for an icon button. Write the same words as `aria-label`.
- **A field without a label.** `control-has-associated-label` ignores `<input>` and `<textarea>`, because their label often stands in another component. axe finds them on the built page, and `pan-8432-structure.spec.ts` allows none on any desktop page.
- **Click handlers on a `<div>`, `autoFocus` and `tabIndex`.** Those rules are off: many hits are right as they are. Try the page with the keyboard.

An inline `eslint-disable` has no effect, because lint runs with `--no-inline-config`.

### The list of today's files

`eslint-a11y-allowlist.json` names the files that broke a rule when the rules were turned on. The rules are off in them. To take a file off the list:

1. Remove its path from `eslint-a11y-allowlist.json`.
2. Run `npx eslint <the file> --no-inline-config` and repair what it reports.
3. Commit both together. A shorter list needs no reason.

A commit that adds a path must name an issue in its message, or `npm run lint:ratchet-audit` rejects it. Add one only when main broke a file before this check reached it.

### What it costs

The rules add about 1 second to the ESLint step: 0.74 s in the rules and 0.2 s to load the plugin, measured on 2027-01-01 over all `.tsx` files of the page with `TIMING=all`.

## axe

Two browser tests run axe-core on the built page and compare what it finds with `scripts/a11y-baseline.txt`:

| Test | Pages | Rules |
| --- | --- | --- |
| `src/dashboard/frontend/tests/pan-7927-axe.spec.ts` | the 13 pages with example data of `fixtures/theme-pages.ts`: Project home, conversations, an issue, the board, Settings, Simple mode and two phone pages | every WCAG 2.2 A and AA rule of axe in Ledger light, and contrast in all eight themes, light and dark |
| "axe finds nothing new on the phone screens" in `tests/pan-7942-phone-themes.spec.ts` | the screens of the phone app and of the phone view | the same rules without contrast, which the other tests of that file measure |

They leave out the theme specimens in Settings, which show other themes on purpose.

**Rows are measured by their title.** A row of the conversation list holds its own controls, a cost and a time. It is no button with words on it, so `runAxe` drops `label-content-name-mismatch` for such a row when its name contains its title. A row whose name lacks the title is still reported. This is the only exception; `ROWS` and `ROW_TITLES` in `tests/fixtures/axe.ts` define it.

Two more tests have no list, because they allow nothing:

| Test | Pages | What it refuses |
| --- | --- | --- |
| `src/dashboard/frontend/tests/pan-8432-structure.spec.ts` | every desktop page: those of `fixtures/theme-pages.ts` and those of `fixtures/tab-pages.ts` | a page without exactly one main area and one visible level 1 heading, a skipped heading level, a main area or a top bar inside another area, and a field without a name: a native field (`label`), a list (`select-name`), a switch (`aria-toggle-field-name`) or a text box of its own (`aria-input-field-name`). Also a control in a control (`nested-interactive`), a list, tree or tab list with a wrong child or parent (`aria-required-children`, `aria-required-parent`), a button or link without a name (`aria-command-name`), an attribute or role that does not fit (`aria-allowed-attr`, `aria-allowed-role`, `aria-prohibited-attr`) and a definition list with other content (`definition-list`, `dlitem`) |
| `src/dashboard/frontend/tests/pan-8430-contrast.spec.ts` | the same pages, light and dark: the main pages (`THEME_PAGES`, `SIMPLE_PAGES`), the search of a conversation, the New conversation dialog and the file editor in all eight themes, and the tab pages in Ledger and Broadsheet | a text or a hint in a field below 4.5 to 1, also under the pointer; a field whose edge has less than 3 to 1; anything that takes the focus and shows it with less than 3 to 1 |

The first names the page and the rule, for example `tab-health: heading-order`. The second names the page, the look, the measured ratio and the element, for example `settings, kiln dark, under the pointer: 4.21: "Off" rgb(…) on rgb(…) <span class="…">`. A new path in `TAB_PATHS` is tested by both without a change here.

The contrast test measures a page as it opens. Another dialog or menu is measured only when it is in `OPENED` in that file; add one when you give it its own colors, edges or focus rings.

A page can load a part late, and with it the heading. So `withLookPage` (`fixtures/theme-pages.ts`), which opens the pages of this test, of the axe test and of the audit, first waits for a level 1 heading in the main area. It waits 15 seconds at most and then reads the page as it is. A page whose main area gets no such heading says so with `noMainHeading`, so that it costs no time. A spec that reads a whole page opens it with `withLookPage` and adds no wait of its own.

What axe does not see: whether the keyboard gets everywhere, where the focus goes, whether a message is spoken, whether a name makes sense, and every page that is not in the table. The review in `docs/audits/` covers these.

### When the test fails

The message names the page, the rule with its WCAG number, both counts and up to three selectors:

```text
settings: 14 × label (WCAG 4.1.2), 13 allowed:
    #new-field
      <input id="new-field" type="text">
```

Repair your element. The rule's page on `dequeuniversity.com` shows how. If the count rose because the example data got more rows of a known problem, repair the row; do not raise the count.

### When the test prints a row to lower

Fewer problems than the list allows pass, and the output names the row, for example `scripts/a11y-baseline.txt, lower to: 12 settings|label`. Change or remove that row in the same pull request, so nobody can bring the problem back. To write all rows again:

```bash
npm run build
cd src/dashboard/frontend
PAN_A11Y_WRITE=1 npx playwright test tests/pan-7927-axe.spec.ts --workers=1
PAN_A11Y_WRITE=1 npx playwright test tests/pan-7942-phone-themes.spec.ts -g PAN-7927 --workers=1
```

A row is `<count> <page>|<rule>`, for contrast `<count> <page>|color-contrast@<theme>-<mode>`. No contrast row is left (PAN-8430), so every new contrast fault fails the test. A commit that raises a count must name an issue in its message, or `npm run lint:ratchet-audit` rejects it.

### What it costs

Measured in CI on 2027-01-01. The limits are 90 s for the first test and 20 s for the second.

| Test | Seconds | Job | Longer by |
| --- | --- | --- | --- |
| `pan-7927-axe.spec.ts` | 52 | `test-e2e-shard (6/6)` | about 26 s |
| "axe finds nothing new on the phone screens" | 13 | `test-e2e-shard (3/6)` | about 6 s |

A job runs two tests at a time, so it gets longer by about half of the seconds. The other four jobs get nothing. When the tests are divided differently among the jobs, the same seconds move to another one.

The first test opens four pages at a time. One after another they took 121 s, because a page needs up to 8 s until its connection sign stands still. If the test goes above 90 s again, leave out `conversations` first and then `issue-planned`: other pages show nearly the same.

`pan-8430-contrast.spec.ts` spends most of its time in one pass over the pages that its first three tests share. The pass opens six pages at a time and changes the theme without loading again. Its limit is 90 s in CI. With every page in all eight themes it took 240 s in `test-e2e-shard (5/6)` on 2027-01-02, and now it takes 84 s there. Three things make it shorter: the tab pages are measured in Ledger and Broadsheet only, axe checks only faded text and text on a gradient, and the color of a stack of backgrounds is read once. The themes share their token checks with `state-tokens-contrast.test.ts`, which covers all 16 looks.

## Colors that can be read

`src/__tests__/state-tokens-contrast.test.ts` measures the colors of every theme on every surface, and `pan-8430-contrast.spec.ts` measures the built pages. When you write a component:

- **A signal color is a fill, and its `-foreground` is the text.** `--success` fills a button or draws a border; as text it has 2.1 to 4.4 to 1. In Tailwind, `text-success` and its like already draw the text color, while `bg-success` and `border-success` draw the fill. `text-primary` draws `--primary-ink`. In a CSS module or an inline style, write `var(--success-foreground)` or `var(--primary-ink)` yourself. Text on a solid fill has an `-ink`, such as `--success-ink`.
- **Muted is the faintest text.** `--muted-foreground` is just strong enough, so do not put an opacity on it. `text-muted-foreground/70` draws nothing of its own at all, because Tailwind cannot fade a variable. This is so for text, background and ring colors.
- **A line can be faded** (PAN-8555). `border-*`, `divide-*` and `outline-*` take an opacity: `border-border/70` is the border color at 70 percent. Use a step of Tailwind's scale, or `/32`, or `/[0.08]`; another number draws nothing, and the line is then almost white in dark mode. Never fade the edge of a field: it loses its 3 to 1.
- **The edge of a field is `--field-border`.** One rule in `index.css` gives it to every `input`, `select` and `textarea`: inside them `--border` and `--input` mean the strong color. Cards and buttons keep the faint one.
- **The focus ring of a field comes from `index.css` too.** Do not write one. If the field has an icon or buttons beside it and the edge belongs to the box around them, give that box the class `field-frame` and a border in `var(--field-border)`. The box then shows the ring.
- **Everything else that takes the focus** needs a ring in `--ring`. `outline-none` is for a heading or a panel with `tabIndex={-1}` that code focuses. Put the ring inside (`-outline-offset-2`) where a parent clips.

## Names

**A control is named by the words that it shows.** Somebody who uses voice control says what they see, so "click New" must find the button "New" (WCAG 2.5.3). Take the first that fits:

1. The shown words say enough: write no `aria-label`. What else helps goes into `title`.
2. Words are missing: write no `aria-label`, and add them as hidden text with the space inside the element, for example `New<span className="sr-only"> conversation</span>`.
3. Otherwise write an `aria-label` that starts with the shown words, then a colon and the object: `Show answers: Ops in Slack`. Build it from the same expression as the shown words when they change.

Put `{' '}` between neighbouring elements with text, or axe reads their words as one. Words that show only while a request runs ("Saving…") and key hints need not be in the name. When a width hides words, give the button its whole name as hidden text and the shown words `aria-hidden`, as the agents button does.

**A field is named by its caption.** A visible caption is a `<label htmlFor>` with an id from `useId()`; in Settings, `SettingsRow` takes `htmlFor`. A field without a caption gets an `aria-label`; its placeholder is no name. `Toggle` takes `ariaLabel`, with exactly the words of the caption. A caption over a row of buttons has an id, and the row has `role="group"` and `aria-labelledby`.

**A conversation row** is named by `conversationRowName()`: what is unread, the title, the role in a lane and the state. Cost, model and time stay out.

## A row with controls

No button, link, tab or option holds another control. A screen reader treats what is in a button as its picture: it leaves the inner controls out, or reads everything as one.

**A row** is a plain box for the mouse. It keeps `onClick` and `onContextMenu` and has no `role`, no `tabIndex` and no key handler. Its title is the control: a link (`IssueAnchor`) or a button that carries the name of the row in `aria-label` and the rest in `aria-describedby`. A click or Enter on the title reaches the box, so a button that only opens the row has no `onClick` of its own. The other controls stand beside the title. Examples: `backlog/list/IssueRow.tsx`, `issue-view/AgentStepRow.tsx`.

```tsx
<div onClick={open}>
  <IssueAnchor issueId={id} onOpen={open} aria-label={`${id} ${title}`}>{title}</IssueAnchor>
  <button type="button" onClick={stopAndShowMenu}>⋯</button>
</div>
```

A card of the board is a `group` with a name, because Enter on it starts a drag (`KanbanBoard/cards/KanbanCards.tsx`).

**A tab with a close button, and a suggestion with a remove button,** stand beside that button. An empty element is the tab list or the list box and owns the tabs or options by id; the box around each pair has no role. Examples: `Stage/PaneBar.tsx`, `Stage/panes/browser/BrowserOmnibox.tsx`.

```tsx
<div role="tablist" aria-label="Workspace panes" aria-owns="tab-0 tab-1" />
<div>
  <div role="tab" id="tab-0" tabIndex={0} aria-selected>Agent</div>
  <button type="button" aria-label="Close Agent">×</button>
</div>

<div role="listbox" aria-label="Suggestions" aria-owns="suggestion-0" />
<div>
  <div role="option" id="suggestion-0" aria-selected={false}>overdeck.ai</div>
  <button type="button" aria-label="Remove overdeck.ai from history">×</button>
</div>
```

**A header in a tree** is a `treeitem` too, because a tree holds nothing else. It has no tab stop, so the arrow keys pass it; a header that folds holds its button (`CommandDeck/ConversationList.tsx`).

A focus ring goes inside (`outline-offset: -2px`) where the box around the control cuts it off.

## Say something to a screen reader

Call `announce(text, key?)` from `src/dashboard/frontend/src/lib/announcer.ts` for a message that nobody has to answer, such as "Message sent.". It writes the text into the one hidden live region of the page.

- **Never use `role="status"` alone for a message that must be heard.** Orca gets it from the browser and does not speak it, as the control step of `tests/pan-7927-orca.spec.ts` shows. Visible text that changes can keep the role.
- **Give a message that two places can announce a `key`.** The same key is spoken once.
- **Do not announce every change.** An answer is spoken when it is finished, and only in the conversation that the person looks at.

**Headings.** The page owns its one `h1`. If it shows no title, it has a hidden one (`className="sr-only"`). The title of a conversation or an issue is an `h2`, because a deck can show several; the phone shows a conversation as the page, so there it is the `h1`. `components/chat/headingLevels.tsx` holds the levels inside a conversation: each message is one below the title, and the headings in its text stand below that.

**The terminal.** `components/terminal/TerminalTextAddon.ts` offers the visible rows as text in the group "Terminal text". `screenReaderMode` of xterm.js stays off, because of three faults measured with Orca 46.1: Shift+Tab leaves the terminal and also reaches the program, text without a key press (emoji, input method, dictation) is lost, and a line that redraws itself is spoken again and again.

## Review again

The review of 2027-01-01 is in [docs/audits/pan-7927-accessibility.md](audits/pan-7927-accessibility.md): 34 findings, each with its ticket. Two tools measure what axe and lint do not see. Neither runs on pull requests. Build first with `npm run build`; both use their own dashboard with example data.

| Tool | What it measures | Time | Results |
| --- | --- | --- | --- |
| `npx playwright test tests/pan-7927-audit.spec.ts --workers=2` in `src/dashboard/frontend` | the way of the Tab key, focus after a dialog, focus rings and field borders in all themes, target sizes, zoom, motion, color alone and forced colors, on 64 pages | about 5 minutes | `src/dashboard/frontend/test-results/pan-7927/`: one JSON file for each measure, and `pictures/` |
| `bash scripts/a11y-orca.sh` | what Orca says on the main pages, on a virtual screen without sound (Linux with Orca and Xvfb) | a few minutes | `orca/orca.log` in the same folder; the script prints the path |

Playwright empties `test-results/` when a run starts, so copy what you want to keep. Check each hit on the page before you call it a problem: the report lists the false alarms. When a ticket is done, change its rows in the report and the page for users, `features/accessibility.mdx`.
