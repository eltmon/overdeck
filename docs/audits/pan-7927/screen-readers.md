# What a screen reader says on the main pages (PAN-7927)

Measured on 2027-01-01 with Orca 46.1 and Chromium 161 (Playwright's Chrome for Testing) on Linux, on pages with
example data. `npm run build && bash scripts/a11y-orca.sh` repeats it: on a virtual screen, without a sound. The
quotes are `SPEECH OUTPUT` lines of Orca's own log. `…` marks a part that is left out here.

**Measured again on 2027-01-01 after the repair in [PAN-8432](https://github.com/eltmon/overdeck/issues/8432).** The
section [After PAN-8432](#after-pan-8432) has the new quotes. Everything between here and there is the first
measurement. [After PAN-8428](#after-pan-8428) has the names of controls and rows, measured on 2027-01-02.

## Results in short

| Message | Result |
| --- | --- |
| A new answer in a conversation | **no event**: nothing tells a screen reader that it came |
| A question of an agent | **spoken**, with its choices; the focus moves into the dialog |
| A permission prompt | **spoken**, but without the command that the agent wants to run; the focus stays where it was |
| An error when a message cannot be sent | **spoken** |

The three possible results are: *spoken*; *event delivered but not spoken* (the page announced it, Orca kept silent);
*no event* (the page announced nothing).

**Control.** A bare page with four elements shows what this setup can hear. `role="alert"` and `aria-live="polite"` are
spoken. `role="status"` was delivered but not spoken, also on this bare page. So a silent `role="status"` message in
Overdeck says nothing about Overdeck.

```text
SPEECH OUTPUT: 'Two files left'        (aria-live="polite")
SPEECH OUTPUT: 'The disk is full'      (role="alert")
```

## Project home

By heading (`h`), then by Tab:

```text
SPEECH OUTPUT: 'overdeck heading level 2.'
SPEECH OUTPUT: 'Needs you heading level 3.'
SPEECH OUTPUT: 'Pipeline heading level 3.'
SPEECH OUTPUT: 'Recent changes on main heading level 3.'
SPEECH OUTPUT: 'Browser heading level 3.'
SPEECH OUTPUT: 'Explore heading level 3.'
SPEECH OUTPUT: 'Needs you4+ heading level 2.'
SPEECH OUTPUT: 'Wrapping to top.'

SPEECH OUTPUT: 'Search issues, conversations, commands… Ctrl K push button.'
SPEECH OUTPUT: '4 things need you. Not complete: still reading agents and issues. collapsed push button.'
SPEECH OUTPUT: 'Switch to dark mode push button.'
SPEECH OUTPUT: 'Work, 4+ need you push button.'
```

- **Good:** every section has a heading, and each of the 14 buttons that Tab reached has a name that says what it does.
- **Missing:** a heading of level 1. "Needs you4+" runs the title and the count together.

## A conversation: send a message and hear the answer

```text
SPEECH OUTPUT: 'Last hour1 heading level 2.'
SPEECH OUTPUT: 'Wrapping to top.'
SPEECH OUTPUT: 'horizontal splitter Resize composer clickable.'
SPEECH OUTPUT: 'Ask anything. $ skills, / commands entry.'
```

- **Good:** the message box can be reached and left with Tab and Shift+Tab, and what is typed is spoken.
- **Missing:** the only heading of the page belongs to the list on the left. The title of the conversation and its
  messages are no headings, so nobody can jump to them. The message box has no name; Orca reads its placeholder.
- **Missing:** after Enter, Orca says nothing, so it is not clear that the message was sent. The answer appeared on the
  page and Orca stayed silent for the 12 seconds that the test waited. Result: **no event**.

## A question and a permission prompt

The question, as it arrived, and then by Tab:

```text
SPEECH OUTPUT: 'Orca listens here dialog Which color has the door?'
SPEECH OUTPUT: 'Blue.'
SPEECH OUTPUT: 'not selected radio button'
SPEECH OUTPUT: 'Green.'
SPEECH OUTPUT: 'Add a note (optional) entry Anything the agent should know with your answer.'
SPEECH OUTPUT: 'Minimize push button.'
```

- **Good:** result **spoken**. The focus moves into the dialog, Tab stays inside, and each choice says whether it is
  chosen.

The permission prompt, as it arrived ("Orca listens here" is the title of the conversation):

```text
SPEECH OUTPUT: 'Orca listens here · Main agent · Bash'
SPEECH OUTPUT: 'Permission needed'
SPEECH OUTPUT: 'Answer'
```

- **Good:** result **spoken**.
- **Missing:** the command (`rm old-list.txt`) and the reason are not spoken. The focus does not move to the card, and
  the next six presses of Tab went through the message box controls to the activity feed, not to the buttons of the
  card. They stand before the message box: Shift+Tab reaches them after two more stops. Their names, "Allow once" and
  "Deny", do not say the command either.

## A list of hundreds of conversations

301 rows; the focus on a row, then the arrow keys and Tab:

```text
SPEECH OUTPUT: 'Conversations tree'
SPEECH OUTPUT: 'Idle: many-1-0 Investigate the flaky upload test, run 1 just now $1.40 +13 −3 Harness Claude Code, Fable 5.2 Settle Investigate the flaky upload test, run 1 Stop agent for many-1-0 Favorite Investigate the flaky upload test, run 1 Open beside More actions for Investigate the flaky upload test, run 1.'
SPEECH OUTPUT: 'tree level 2.'
SPEECH OUTPUT: 'Settle Investigate the flaky upload test, run 2 check box not checked.'
SPEECH OUTPUT: 'Stop agent for many-2-0 push button.'
```

- **Good:** the list is a tree, the arrow keys move by row, and the level and the open or closed state are spoken.
- **Missing:** a name for the row. Orca reads all of its content, with the names of five buttons, so the title comes
  three times or more in one row. Somebody who goes down the list hears about 50 words for each row.

## An error

The server refuses a message:

```text
SPEECH OUTPUT: 'Delivery not confirmed (500): The session refused the message.'
```

- **Good:** result **spoken**, at once.

## Settings

By heading, then by selection list (`c`), checkbox (`x`) and field (`e`):

```text
SPEECH OUTPUT: 'Settings heading level 1.'
SPEECH OUTPUT: 'Appearance heading level 2.'
SPEECH OUTPUT: 'Workhorse Models heading level 3.'
SPEECH OUTPUT: 'Plan model combo box.'
SPEECH OUTPUT: 'Global swarm auto advance check box checked.'
SPEECH OUTPUT: 'merge-agent check box not checked.'
SPEECH OUTPUT: 'Jira site entry https://acme.atlassian.net.'
SPEECH OUTPUT: 'API token password text.'
```

- **Good:** the headings have an order, and the first lists, boxes and fields that the keys reached all have a name.
- **Missing:** nothing in these steps. They reached 9 controls; axe finds others on this page without a name.

## The terminal

```text
SPEECH OUTPUT: 'Terminal input entry.'
SPEECH OUTPUT: 'Cycle terminal theme: auto, light, or dark push button.'
```

- **Missing:** the text of the terminal ("All tests passed.") was never spoken, in two runs. The terminal draws it for
  the eye only, and the mode of xterm.js for screen readers is off.
- In one run the arrow key left the terminal (Orca's reading mode); in the other it stayed in it and was silent
  (Orca's focus mode). Which mode is on depends on how the person arrived.

## After PAN-8432

The same journeys with the same versions of Orca and Chromium. The spec now fails when one of these messages is not
spoken.

| Message | Before | Now |
| --- | --- | --- |
| A message was sent | no event | **spoken** |
| A new answer in a conversation | no event | **spoken** |
| A permission prompt | spoken without its command | **spoken** with the command and the reason |
| The text of the terminal | never spoken | **read** row by row with the Down key |

A conversation by heading, then a message and its answer. The focus stayed in the message box:

```text
SPEECH OUTPUT: 'No project heading level 1.'
SPEECH OUTPUT: 'Orca listens here heading level 2.'
SPEECH OUTPUT: 'You heading level 3.'

SPEECH OUTPUT: 'Message sent.'
SPEECH OUTPUT: 'Answer: The tea is beside the kettle.'
```

The permission prompt, as it arrived:

```text
SPEECH OUTPUT: 'Permission needed'
SPEECH OUTPUT: 'Orca listens here · Main agent · Bash: rm old-list.txt · The command removes a file.'
SPEECH OUTPUT: 'Answer'
```

Project home starts with a heading of level 1, and the top bar is an area:

```text
SPEECH OUTPUT: 'banner'
SPEECH OUTPUT: 'Project overdeck heading level 1.'
SPEECH OUTPUT: 'overdeck heading level 2.'
```

The terminal. From the button after the view switch, six presses of the Down key:

```text
SPEECH OUTPUT: 'Terminal text panel.'
SPEECH OUTPUT: 'npm test.'
SPEECH OUTPUT: 'All tests passed.'
```

In the terminal itself Shift+Tab still goes to the program, and the focus stays there.

- **Not changed:** the focus does not move to the card of a permission prompt. Shift+Tab from the message box reaches it.
- **Good to know:** Orca may read a whole page aloud after it has loaded. What the dashboard announces in that time can be
  lost. The Control key stops the reading.

## After PAN-8428

The same journeys with the same versions of Orca and Chromium, on 2027-01-02. This repair is about names.

The message box has a name, and the grey hint comes after it:

```text
SPEECH OUTPUT: 'Message entry Ask anything. $ skills, / commands.'
```

A row of the conversation list is its title and its state:

```text
SPEECH OUTPUT: 'Conversations tree'
SPEECH OUTPUT: 'Repair the date picker test, case 0, Working.'
SPEECH OUTPUT: 'Investigate the flaky upload test, run 1, Idle.'
SPEECH OUTPUT: 'Plan the export rework, step 1, Ended.'
```

The names of buttons start with the words on them:

```text
SPEECH OUTPUT: 'Needs you: 4+. Not complete: still reading agents and issues. collapsed push button.'
SPEECH OUTPUT: '2 agents working collapsed push button.'
SPEECH OUTPUT: 'Thinking: high push button.'
SPEECH OUTPUT: 'Send: normally collapsed push button.'
```

Settings, by selection list and checkbox. These keys reach 9 controls; axe finds none without a name on the whole page:

```text
SPEECH OUTPUT: 'Plan model combo box.'
SPEECH OUTPUT: 'Advance waves automatically check box checked.'
```

- **The terminal, in two runs:** in the first, Orca was in its reading mode, the Up key left the terminal and the check
  of Shift+Tab failed. In the second, for this journey alone, it passed and the text was read. The first measurement
  describes the same difference.

## VoiceOver

The ten steps for both systems are in [#8436](https://github.com/eltmon/overdeck/issues/8436).

| System | Device and version | Result |
| --- | --- | --- |
| macOS | none | **Not tested.** The Mac did not answer on 2027-01-01, and its owner wants to be asked first. The question went to the operator with `pan ask` on 2027-01-01 at 17:43 UTC; there is no answer yet. |
| iOS | none | **Not tested.** The iOS Simulator has no VoiceOver, so a person has to do it with an iPhone. Asked in the same question; there is no answer yet. |
