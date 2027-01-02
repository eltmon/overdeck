# A trial of the first day

Pictures for #8467. They show the built dashboard on a stand-in home that has every program and sign-in, and a real
trial that it opened. Nothing in them is faked.

To take them again: `npm run build`, then `npx playwright test tests/pan-8467-trial-pictures.spec.ts` in
`src/dashboard/frontend`.

## What the operator sees for the first time

The mockup of #8158 has the first screen, and none of these parts:

- **The entry** "Try the first day", under "Back to the simple view" in the Help menu and in the search window. Both are
  found with "first day", because both answer the same wish.
- **The line** at the top of every page of the trial. It is quiet and always there: it says where you are, that your own
  Overdeck is safe, and how to get out. Below it is the first screen of the mockup, unchanged.
- **The question at the end.** It names what you made, so nobody deletes something by accident. "Keep it" has the focus,
  and closing the question keeps the trial too.
- **The two entries of a kept trial:** "Go on with your trial" and "Delete the trial".

## Pictures

| State | 1440 px | 390 px | In the mockup |
|---|---|---|---|
| The search window, found with "first day" | <img src="1440-01-search-window.png" width="430" alt="The search window, found with first day at 1440 px"> | <img src="390-01-search-window.png" width="200" alt="The search window, found with first day at 390 px"> | not in it |
| The Help menu | <img src="1440-02-help-menu.png" width="430" alt="The Help menu at 1440 px"> | <img src="390-02-help-menu.png" width="200" alt="The Help menu at 390 px"> | not in it |
| The trial with its line | <img src="1440-03-the-trial.png" width="430" alt="The trial with its line at 1440 px"> | <img src="390-03-the-trial.png" width="200" alt="The trial with its line at 390 px"> | <img src="../pictures/1440-01-first-screen.png" width="300" alt="The first screen in the mockup"> |
| Its end | <img src="1440-04-its-end.png" width="430" alt="Its end at 1440 px"> | <img src="390-04-its-end.png" width="200" alt="Its end at 390 px"> | not in it |
| A trial that was kept | <img src="1440-05-a-kept-trial.png" width="430" alt="A trial that was kept at 1440 px"> | <img src="390-05-a-kept-trial.png" width="200" alt="A trial that was kept at 390 px"> | not in it |
