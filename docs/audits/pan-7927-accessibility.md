# Accessibility review of the whole app (PAN-7927)

Measured on 2027-01-01 on the development state after version 0.104.1, against WCAG 2.2 AA. What the screen reader said, word for word:
[pan-7927/screen-readers.md](pan-7927/screen-readers.md).

## 1. Summary

Overdeck does not meet WCAG 2.2 AA today. Most pages can be used with the keyboard alone, and zoom, the question
dialog and error messages work well, but 8 of the 34 findings remain. The eight of group D (keyboard and focus) are
repaired ([#8431](https://github.com/eltmon/overdeck/issues/8431)), among them the only one that stopped a person
completely: the keyboard could not leave the terminal. The six of group E (headings, landmarks and live messages) are
repaired by PAN-8432 ([#8432](https://github.com/eltmon/overdeck/issues/8432)), the five of group A (names and
labels) by PAN-8428 ([#8428](https://github.com/eltmon/overdeck/issues/8428)), and the five of group C (contrast) by
PAN-8430 ([#8430](https://github.com/eltmon/overdeck/issues/8430)). The two of group B (controls inside controls, and
roles) are repaired by PAN-8429 ([#8429](https://github.com/eltmon/overdeck/issues/8429)). One of the rest needs a
detour or the help of somebody else. Several
come from shared parts (the switch), so one repair each helps on many pages.

**Who is shut out today**

- **People who use only a keyboard:** no finding stops them any more. The terminal kept them (A11Y-01), the issue window and the model
  list did not take the focus (A11Y-06, A11Y-07), the order of issues changed only by dragging (A11Y-10), and the
  focus ring was faint or missing in places (A11Y-05, A11Y-11).
- **People who use a screen reader:** they did not hear that an answer came (A11Y-02), what command they approve
  (A11Y-04), or anything in the terminal (A11Y-03); PAN-8432 repaired these three.
  44 controls in Settings and the message box had no name (A11Y-08, A11Y-12); PAN-8428 repaired them.
  Rows with buttons could be read as one, and some roles did not fit (A11Y-21, A11Y-33); PAN-8429 repaired them.
- **People with low vision:** no text, field border or focus ring on the measured pages is too faint any more. Field borders, message times and focus rings were (A11Y-05,
  A11Y-11, A11Y-16, A11Y-17); PAN-8430 repaired them. A larger text size in the browser still leaves small text (A11Y-26).
- **People who use forced colors:** the switches in Settings do not show whether they are on (A11Y-09).

## 2. Coverage

64 pages and screens: 42 on the desktop, 14 in the phone view, 8 of the phone app. 37 of them had example data; the
others were measured empty. Contrast and focus rings were measured in all eight themes, light and dark.

| Check of the issue | Desktop | Phone view | Phone app |
| --- | --- | --- | --- |
| 1. Keyboard alone | A11Y-01, 05, 06, 07, 10, 11, 19, 20, 27, 28 | no finding | no finding |
| 2. Screen reader | A11Y-02, 03, 04, 08, 12, 13, 14, 15, 21, 22, 23, 33, 34 | A11Y-12, 30 by axe; not checked by ear: needs a person with a phone | A11Y-30 by axe; not checked by ear: same reason |
| 3. Contrast | A11Y-05, 11, 16, 17, 18 | A11Y-17 | A11Y-17 |
| 4. Color alone | A11Y-25 | no finding | no finding |
| 5. Size | A11Y-26, 29, 32 | A11Y-26, 31 | no finding |
| 6. Motion and sound | A11Y-24 | no finding | no finding |
| 7. Forced colors, more contrast | A11Y-09 | not checked: Windows forced colors is a desktop setting | not checked: same reason |

The phone view and the phone app were measured in a browser window of phone size, not on a phone.

## 3. Findings

**Severity.** S1: somebody cannot do the task at all. S2: only with a detour or help. S3: slower or confusing. S4: a
breach that stops nobody. Inside a severity, the surfaces that are used most come first.

**Groups.** A names and labels · B controls inside controls, and roles · C contrast · D keyboard and focus · E headings,
landmarks and live messages · F targets, zoom and text size · G forced colors, motion and color alone · H phone view and
phone app. Files are below `src/dashboard/frontend/src/`.

| ID | What happens to whom | Surface and file | WCAG rule | Sev. | Gr. | Seen by | Ticket |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A11Y-01 | **Repaired.** Shift+Escape leaves it, and the terminal says so while it has the focus. *Before:* Who uses only a keyboard cannot leave the terminal. Tab, Shift+Tab, Escape, F6 and Ctrl+Tab all stay in it, and so do the dashboard shortcuts that were tried (Ctrl+K, Ctrl+J, Ctrl+Alt+1). | Every terminal. `components/XTerminal.tsx` | 2.1.2 No Keyboard Trap | S1 | D | keyboard | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-02 | **Repaired.** The answer is spoken once, when the agent is done. *Before:* A blind person is not told that an answer came. They have to go back and search for it. | Conversation. `components/chat/MessagesTimeline.tsx` | 4.1.3 Status Messages | S2 | E | Orca | PAN-8432, [#8432](https://github.com/eltmon/overdeck/issues/8432) |
| A11Y-03 | **Repaired.** The visible rows are text in the group "Terminal text". *Before:* A blind person hears nothing of the text in the terminal. For a conversation, its message view is the detour. | Every terminal. `components/XTerminal.tsx` | 1.1.1 Non-text Content | S2 | E | Orca | PAN-8432, [#8432](https://github.com/eltmon/overdeck/issues/8432) |
| A11Y-04 | **Repaired.** The command and the reason are spoken, and the buttons are described by them. *Before:* A blind person hears "Permission needed" and the tool, but not the command. The buttons "Allow once" and "Deny" do not name it either, so they may approve something they did not hear. ([picture](pan-7927/permission.png)) | Conversation. `components/chat/ConversationPermissionCard.tsx`, `App/hooks/usePermissionNotifications.ts` | 4.1.3 Status Messages, 1.3.1 Info and Relationships | S2 | E | Orca, keyboard | PAN-8432, [#8432](https://github.com/eltmon/overdeck/issues/8432) |
| A11Y-05 | **Repaired.** Both halves show a ring inside the button, in the color of its text. *Before:* In 14 of 16 looks the focus ring of "New" and of its arrow is nearly the color of the button (from 1.0:1, 3:1 is needed), so the focus seems lost. ([picture](pan-7927/focus-ring.png)) | 42 desktop pages. `components/frame/NewConversationButton.tsx` | 2.4.7 Focus Visible, 1.4.11 Non-text Contrast | S2 | C | keyboard, picture | [#8430](https://github.com/eltmon/overdeck/issues/8430) |
| A11Y-06 | **Repaired.** The list takes the focus, keeps Tab, closes with Escape and gives the focus back. *Before:* The model list opens, but the focus stays on its button. Escape does not close it, and Tab goes on in the page; the list stands at the end of the document. | Every message box. `components/chat/ModelPicker.tsx` | 2.4.3 Focus Order, 4.1.2 Name, Role, Value | S2 | D | keyboard | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-07 | **Repaired.** The window takes the focus, keeps Tab and gives the focus back. *Before:* The issue window covers the page and says it is a dialog, but the focus stays on the page behind it. Tab walks through what is covered (189 stops in all), and a screen reader is not told that it opened. ([picture](pan-7927/issue-window.png)) | Issue window. `components/drawer/IssueDrawer.tsx` | 2.4.3 Focus Order, 2.4.11 Focus Not Obscured | S2 | D | keyboard, picture | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-08 | **Repaired.** Each field and switch is named by its caption. *Before:* A screen reader says "combo box" or "switch" without saying which one: 26 lists, 13 fields, 5 switches. | Settings. `components/Settings/`, for example `sections/JevSettingsPanel.tsx`, `DesktopSettingsSection.tsx`, `OpenRouterPage.tsx` | 4.1.2 Name, Role, Value; 3.3.2 Labels or Instructions | S2 | A | axe, lint | PAN-8428, [#8428](https://github.com/eltmon/overdeck/issues/8428) |
| A11Y-09 | With forced colors the switches vanish, so nobody sees which setting is on. Status dots vanish too, and the chosen filter and menu entry look like the others. "More contrast" of the system changes nothing. ([picture](pan-7927/switch-forced-colors.png)) | Settings, then every page. No file of the app handles `forced-colors` except the PDF viewer | 1.4.11 Non-text Contrast | S2 | G | picture | [#8434](https://github.com/eltmon/overdeck/issues/8434) |
| A11Y-10 | **Repaired.** **Move up** and **Move down** in the menu of a card and on a row of an order book. A card stays in its column, because the column shows the state of the issue. *Before:* The status of an issue on the board, and the place of an issue in an order book, change only by dragging. The board has a keyboard sensor that was not proved to work; the order book has none. | Board, Order books. `components/KanbanBoard.tsx`, `components/orders/BookIssueList.tsx` | 2.5.7 Dragging Movements, 2.1.1 Keyboard | S2 | D | code | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-11 | **Repaired.** Everything that takes the focus shows a ring of 3:1 or more, and fields get theirs from one rule. *Before:* Nothing shows where the focus is. On the Context page a style asks for a ring in a form the browser rejects, `hsl(var(--ring))`, and removes the browser's own ring. ([picture](pan-7927/context-no-ring.png): "Edit source" has the focus) | `/context`: `components/context/ContextPage.css`. A field at the foot of an issue that can merge: `components/issue-detail/IssueDrawerDetails.tsx` | 2.4.7 Focus Visible | S2 | C | keyboard, picture | [#8430](https://github.com/eltmon/overdeck/issues/8430) |
| A11Y-12 | **Repaired.** It is called "Message"; the first screen of the simple Home names it by its question. *Before:* The message box has no name. A screen reader reads the grey hint, which changes from page to page. | Home, conversation, issue, phone. `components/chat/ComposerPromptEditor.tsx` | 4.1.2 Name, Role, Value | S3 | A | axe, Orca | PAN-8428, [#8428](https://github.com/eltmon/overdeck/issues/8428) |
| A11Y-13 | **Repaired.** "Message sent." is spoken. *Before:* After Enter nothing says that the message was sent. | Conversation. `components/chat/` | 4.1.3 Status Messages | S3 | E | Orca | PAN-8432, [#8432](https://github.com/eltmon/overdeck/issues/8432) |
| A11Y-14 | **Repaired.** The title and each message are headings, and every page has one main heading. *Before:* Nobody can jump to a conversation or a message by heading: its title and messages are none. Eleven pages have no main heading. | Conversation, Project home, `/health`, `/agents`, `/god-view` and others | 1.3.1 Info and Relationships, 2.4.6 Headings and Labels | S3 | E | Orca, axe | PAN-8432, [#8432](https://github.com/eltmon/overdeck/issues/8432) |
| A11Y-15 | **Repaired.** A row is read by what is unread, its title and its state, for example "Unread. Fix the login, Working". *Before:* In the list a screen reader reads about 50 words for each conversation, with the names of five buttons; the title comes three times. | Conversation list. `components/CommandDeck/ConversationRow.tsx` | 4.1.2 Name, Role, Value | S3 | A | Orca | PAN-8428, [#8428](https://github.com/eltmon/overdeck/issues/8428) |
| A11Y-16 | **Repaired.** The time, the separator and the model are drawn in the full muted color. *Before:* The time under each message is hardly to be seen: 1.4:1 at 10 px, 4.5:1 is needed. axe did not report it. ([picture](pan-7927/permission.png)) | Conversation. `.messageTimestamp` in `components/CommandDeck/styles/command-deck.module.css` | 1.4.3 Contrast (Minimum) | S3 | C | picture | [#8430](https://github.com/eltmon/overdeck/issues/8430) |
| A11Y-17 | **Repaired.** Every field on the measured pages has an edge of 3:1 or more, from the new color `--field-border`. *Before:* The border of nearly every field, list and text box is fainter than 3:1, in all looks. Half of them are below 1.5:1. | All three surfaces. `--input`, `--border` in `index.css`, `themes/*.css` | 1.4.11 Non-text Contrast | S3 | C | measured | [#8430](https://github.com/eltmon/overdeck/issues/8430) |
| A11Y-18 | **Repaired.** Every text on the measured pages reaches 4.5:1 in all looks, at rest and under the pointer. *Before:* Grey and colored small text is a little too faint, mostly in Broadsheet and Ledger light (4.2 to 4.4:1), and there also under the pointer. Some other looks have up to three such places on an issue. | 22 pages | 1.4.3 Contrast (Minimum) | S3 | C | axe, measured | [#8430](https://github.com/eltmon/overdeck/issues/8430) |
| A11Y-19 | **Repaired.** The first Tab shows **Skip to content**. *Before:* The message box of a conversation is the 50th stop of the Tab key, and no link skips the bars before it. | Every desktop page. `App.tsx` | 2.4.1 Bypass Blocks | S3 | D | keyboard | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-20 | **Repaired.** The switch **Single-key shortcuts** in Settings → Appearance turns them off. *Before:* Single keys such as N, J, K, ? and [ act at once and cannot be turned off. Speech control that types letters can set them off by accident. | Every desktop page. `lib/shortcuts/` | 2.1.4 Character Key Shortcuts | S3 | D | code, user docs | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-21 | **Repaired.** The title or the label of a row is its control, and the other buttons stand beside it. A card is a named group. *Before:* A row is a button and holds more buttons, so a screen reader may leave out the inner ones or read all as one. | "Recent changes" on Project home (45 rows), pipeline rows, board cards, pane tabs with their close button | 4.1.2 Name, Role, Value | S3 | B | axe | PAN-8429, [#8429](https://github.com/eltmon/overdeck/issues/8429) |
| A11Y-22 | **Repaired.** The name contains the words on the button, also where they change with its width or state. *Before:* The name for a screen reader differs from the words on the button, so "click New" by voice does not work. | New conversation, Needs you, agents menu, version, facts on Project home, Send mode | 2.5.3 Label in Name | S3 | A | axe | PAN-8428, [#8428](https://github.com/eltmon/overdeck/issues/8428) |
| A11Y-23 | **Repaired.** The caption of a field is its label, and a caption over buttons names their group. *Before:* A caption stands over a field or a row of buttons, but is not tied to it. | Search filters: `components/conversations/FacetPanel.tsx` (8). Effort: `components/PlanEffortPicker.tsx` | 1.3.1 Info and Relationships | S3 | A | lint | PAN-8428, [#8428](https://github.com/eltmon/overdeck/issues/8428) |
| A11Y-24 | With "reduce motion" on, working dots, pulses and spinners still move. The turning brand mark cannot be stopped. Nothing flashes. | Conversation, Home, board, Settings, `/god-view`. `index.css`, block `prefers-reduced-motion`, knows only some classes | 2.2.2 Pause, Stop, Hide | S3 | G | measured | [#8434](https://github.com/eltmon/overdeck/issues/8434) |
| A11Y-25 | The dot before the agent's name says active, waiting or idle by color alone. ([picture](pan-7927/activity-dots.png), as with red-green blindness) | Activity feed. `components/sessionFeed/ConversationFeedCard.tsx` | 1.4.1 Use of Color | S3 | G | picture | [#8434](https://github.com/eltmon/overdeck/issues/8434) |
| A11Y-26 | With larger text from the browser settings a third of the letters stays small (34 %, down to 7 px), and the icons of the left menu are cut off. Zoom does not have this problem. ([picture](pan-7927/text-200.png)) | Desktop 35 %, phone view 30 %, phone app 0 %. Sizes in px in the class names | 1.4.4 Resize Text (zoom meets it) | S3 | F | measured, picture | [#8433](https://github.com/eltmon/overdeck/issues/8433) |
| A11Y-27 | **Repaired.** The edges are Tab stops that the arrow keys move, the Deacon tile opens with Enter, and the row of numbers takes the focus when it does not fit. *Before:* Some things work only with the mouse: the width of the lists, of split panes, of the work dock and of the diff, the height of the terminal drawer, opening the Deacon tile, and scrolling the row of numbers on Work: List. | `components/frame/LeftColumn.tsx`, `components/Stage/PaneLayoutView.tsx`, `components/dock/WorkDock.tsx`, `components/DiffPanelShell.tsx`, `components/terminal/TerminalDrawer.tsx`, `components/CommandDeck/DeaconStatus.tsx` | 2.1.1 Keyboard | S3 | D | code, axe | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-28 | **Repaired.** The bar takes no focus while it is invisible. *Before:* The bar for closing several issues is invisible while none is chosen, but Tab still stops on its buttons "Close Out" and "Cancel". The focus seems lost for two steps. | Board. `components/BulkActionBar.tsx` | 2.4.7 Focus Visible | S3 | D | keyboard, code | [#8431](https://github.com/eltmon/overdeck/issues/8431) |
| A11Y-29 | Small buttons that stand close together are below 24 × 24 px: copy a commit, close a pane, fold a row. | Conversation list, issue, Project home | 2.5.8 Target Size (Minimum) | S3 | F | axe | [#8433](https://github.com/eltmon/overdeck/issues/8433) |
| A11Y-30 | Heading levels are skipped, and parts of the screen lie outside every landmark. | `/m?tab=to-approve`, `/shell/settings`, `/shell/pair` and other phone screens | 1.3.1 Info and Relationships (best practice) | S4 | H | axe | [#8435](https://github.com/eltmon/overdeck/issues/8435) |
| A11Y-31 | The message box is 36 px high; the issue asks for 44 px on a phone. WCAG asks for 24 px, so this is no breach of AA. | `/m?conversation=…` | 2.5.5 Target Size (Enhanced, AAA) | S4 | H | measured | [#8435](https://github.com/eltmon/overdeck/issues/8435) |
| A11Y-32 | At 400 percent an open Activity feed covers the whole page until it is closed. ([picture](pan-7927/zoom-400.png)) | Every desktop page | 1.4.10 Reflow | S4 | F | picture | [#8433](https://github.com/eltmon/overdeck/issues/8433) |
| A11Y-33 | **Repaired.** Each of these elements has a role that fits it, and a name. *Before:* Roles that do not fit: a tab list with a menu button in it, a table head without a table, two buttons without a name in an issue, `aria-expanded` on a text field, a definition list with other content. | `components/Stage/PaneBar.tsx`, issue table, `components/workspace/new/SmartWorkspaceField.tsx`, `ship-progress-facts`, `/god-view` | 4.1.2 Name, Role, Value; 1.3.1 Info and Relationships | S4 | B | axe, lint | PAN-8429, [#8429](https://github.com/eltmon/overdeck/issues/8429) |
| A11Y-34 | **Repaired.** One main area, the top bar is a banner, and no level is skipped. *Before:* Settings, Bots, Knowledge and Order books have two main areas, the top bar belongs to no area, and eight pages skip a heading level. | Every desktop page | 1.3.1 Info and Relationships (best practice) | S4 | E | axe | PAN-8432, [#8432](https://github.com/eltmon/overdeck/issues/8432) |

### Every rule that axe or lint reported

| Rule | Finding |
| --- | --- |
| `aria-input-field-name` | A11Y-12 |
| `label`, `select-name`, `aria-toggle-field-name`; lint in `JevSettingsPanel`, `DesktopSettingsSection`, `OpenRouterPage` (label) | A11Y-08 |
| lint in `FacetPanel`, `PlanEffortPicker` | A11Y-23 |
| `label-content-name-mismatch` | A11Y-22 |
| `nested-interactive` | A11Y-21 |
| `aria-required-children`, `aria-required-parent` (issue table), `aria-command-name`, `aria-allowed-attr`, `aria-allowed-role`, `aria-prohibited-attr`, `definition-list`; lint in `SmartWorkspaceField` | A11Y-33 |
| `color-contrast` | A11Y-18 |
| `target-size` | A11Y-29 |
| `scrollable-region-focusable` | A11Y-27 |
| `page-has-heading-one` | A11Y-14 |
| `heading-order`, `region`, `landmark-*` | A11Y-34, on phone screens A11Y-30 |

**False alarms**

- `aria-required-parent` on `/shell/statuses`: a page of specimens shows a menu entry without its menu. No user sees it.
- `button-name` on `/autopreso`: the menu button belongs to the drawing library Excalidraw, not to Overdeck.
- Lint, `alt-text` in `MarkdownDocAssets`: the alternative text arrives with the other properties of the image.
- Lint, `role-supports-aria-props` in `BrowserStreamView`: `aria-description` is allowed since ARIA 1.3; the lint package
  is older.
- Lint, `control-has-associated-label` in `OpenRouterPage`: the button gets its name from `title`.
- Lint, label in `BrowserPasswordSavePrompt`: "Password" stands before masked dots, not before a field.
- "Needs you" in the conversation list shows a hand under the pointer, but a click on it does nothing.

### What works

- No page keeps the keyboard; Shift+Escape leaves the terminal: Tab and Shift+Tab reach the same places on 62 of 64 pages. The two
  Settings pages differ by four places.
- The command palette, the conversation menu, dialog windows and the phone sheets take the focus, close with Escape and
  give the focus back. So do the agents menu and "Needs you", but Tab leaves these two while they are open.
- Orca speaks a question with its choices, and an error at once. The conversation list is a tree with levels.
- Every section of Project home has a heading, and its buttons have names that say what they do.
- At 200 and 400 percent zoom no page as a whole scrolls sideways. The board does, because its columns stand side by side.
- No text or dot on the board needs red and green to be told apart.
- Nothing flashes.

## 4. Answers

**Does a text size setting help? No.** 34 % of the letters on all pages have a fixed size in px (46,821 of 136,610), and
some boxes, such as the left menu, have a fixed width. A setting would make the other two thirds larger and leave the smallest text as it is.
Zoom enlarges everything and works up to 400 percent. First the fixed sizes have to go (A11Y-26); then the text size of
the browser works by itself, and no setting is needed.

**Does every spoken message have a text? Yes.** Each announcement is stored with its text and is listed under
Diagnostics, tab Speech (`SpeechTab.tsx`, `/api/activity/tts`). A question or a permission prompt also stands on the
page itself.

## 5. Done here, not tested, run it again

**Done here.** Three controls got a name: the button for the settings of a terminal, and the progress bars of the
recovery after a restart and of the cookie import. Two checks now run on every pull request, so that it does not get
worse: lint for missing names, and axe on the main pages. [docs/ACCESSIBILITY.md](../ACCESSIBILITY.md) describes both.

**Not tested**

- **VoiceOver on macOS and iOS.** The operator was asked on 2027-01-01 and has not answered yet. The steps wait in [#8436](https://github.com/eltmon/overdeck/issues/8436).
- **Windows with a contrast theme.** Forced colors were switched on in Chromium on Linux only.
- **A real phone**, with its own text size, and the phone app as an installed app.
- **Other screen readers** (NVDA, JAWS, TalkBack), **speech control** and **other browsers**.
- **27 pages with content.** They were measured empty: the list is in the output of the measuring test, `test-results/pan-7927/`, with `seeded: false`.

**Run it again**

```bash
npm run build
cd src/dashboard/frontend
npx playwright test tests/pan-7927-audit.spec.ts --workers=2     # keyboard, focus, contrast, zoom, motion, color
npx playwright test tests/pan-7927-axe.spec.ts --workers=2       # axe against the list of today
cd ../../.. && bash scripts/a11y-orca.sh                         # Orca on a virtual screen
```
