# Step 4: every thing has its own folder, mockup and running dashboard

Pictures for #8318, the fourth of six steps of #8158. "Running" is the built dashboard on a new, empty home with a
stand-in program in place of Claude Code. The conversation is a real one that a message on the first screen started.
The files in its folder were put there by the test. No real account was used.

To take them again: `npm run build`, then `npx playwright test tests/pan-8318-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **The list is in a dialog**, "Show the files", which opens from the menu of the conversation. The mockup shows it
  under the game on the page "Ready", with the button **Hide the files**. Overdeck has no such page yet. The list is a
  part of its own, so that page can hold it later.
- **The list names real files**, each with a mark for a file or a folder: files first, then folders. The mockup names
  the made thing, "Space game (game)".
- **The folder has the words of the first message** as its name, here "A small game with a spaceship". The mockup says
  "Space game".
- **A button "Open the folder"** stands in the dialog. The folder also opens at once when the dialog opens, on the
  computer that Overdeck runs on.
- **"Kept on the computer that Overdeck runs on"** stands in place of "Kept on this computer" where the person may look
  from another computer. "On this computer" would be wrong there.
- **The states that the mockup lacks** have pictures too: the menu, an empty folder, a folder that is gone, and the
  view from another computer.

## Words that nobody has approved yet

The mockup gave "Show the files", "Overdeck › …" and "Kept on this computer". The plan added these:

- The button: "Open the folder".
- An empty folder: "Nothing is in it yet."
- A folder that is gone: "This folder is not there any more."
- A folder that did not open: "The folder did not open. It is in your home folder."
- A list that could not be read: "Overdeck could not read the files. Try again.", with the button "Try again".
- More than 200 entries: "and 12 more".
- From another computer: "Kept on the computer that Overdeck runs on".

## 1440 px

| State | Mockup | Running |
|---|---|---|
| The menu of the conversation | not in the mockup | <img src="1440-01-menu.png" width="430" alt="Running: The menu of the conversation"> |
| The files | <img src="../pictures/1440-07-changed-and-files.png" width="430" alt="Mockup: The files"> | <img src="1440-02-files.png" width="430" alt="Running: The files"> |
| An empty folder | not in the mockup | <img src="1440-03-empty.png" width="430" alt="Running: An empty folder"> |
| The folder is gone | not in the mockup | <img src="1440-04-gone.png" width="430" alt="Running: The folder is gone"> |
| Seen from another computer | not in the mockup | <img src="1440-05-another-computer.png" width="430" alt="Running: Seen from another computer"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| The menu of the conversation | not in the mockup | <img src="390-01-menu.png" width="220" alt="Running: The menu of the conversation"> |
| The files | <img src="../pictures/390-07-changed-and-files.png" width="220" alt="Mockup: The files"> | <img src="390-02-files.png" width="220" alt="Running: The files"> |
| An empty folder | not in the mockup | <img src="390-03-empty.png" width="220" alt="Running: An empty folder"> |
| The folder is gone | not in the mockup | <img src="390-04-gone.png" width="220" alt="Running: The folder is gone"> |
| Seen from another computer | not in the mockup | <img src="390-05-another-computer.png" width="220" alt="Running: Seen from another computer"> |
