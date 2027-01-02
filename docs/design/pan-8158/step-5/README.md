# Step 5: one line while it is being made, then the result, mockup and running dashboard

Pictures for #8319, the fifth of six steps of #8158. "Running" is the built dashboard on a new, empty home with a
stand-in program in place of Claude Code. The game and the page in the frame are real files, shown by the real browser of
Overdeck. No real account was used for the two tables of pictures. "With a real account" below has its own.

To take them again: `npm run build`, then `npx playwright test tests/pan-8319-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **The sentence under the green line is the answer of the AI**, because only the AI knows what it made. The mockup has
  fixed sentences there, and after a change one green line, "Done. The ship is bigger now." Here "Done." is green and the
  answer stands below it.
- **No star counter stands over the picture.** Overdeck does not know what a game counts, so the game shows it itself.
- **The buttons for a change fit every game**: "Make it easier" and "Make it slower". The mockup's "Make the rocks
  slower" fits only its own example.
- **The name of the folder is the message**, here "A small game with a spaceship", as since step 4. The folder is made
  before the thing has a title. The title over the picture is the title of the page.
- **The list names real files**, here `index.html`, because it reads the folder. The mockup names the thing, "Space game
  (game)".
- **States that the mockup lacks** have pictures too, because they happen: the buttons for a change, an answer without a
  page, a failure, a computer that cannot show the thing, and a question.

## Words that nobody has approved yet

The mockup gave the lines for a game and a page, the buttons below the picture and "What should be different?". The plan
added these:

- A thing of another kind: "Making it…" and "It is ready.", with the button "Open".
- After a change: "Done."
- While the browser of Overdeck is on its way: "Soon you can see it here too. You can open it in your browser now."
- Where it cannot run: "You can open it in your browser."
- From another computer: "You can open it on the computer that Overdeck runs on."
- The list under "Show details": "Wrote index.html", "Looked at index.html", "Did a step", "Did 3 steps".
- A failure: "This did not work, and it is not your fault. Your message is saved.", with the button "Try again".
- A question that only the program's own window can take: "The AI needs an answer that this page cannot show.", with the
  button "Show everything".
- "Show earlier messages", only when the older part of a long conversation could not be read.
- The buttons for a change. Game: "Make it easier", "Make it slower". Page: "Make it darker", "Make the words bigger".
  Another kind: "Make it simpler", "Make it bigger".

## 1440 px

| State | Mockup | Running |
|---|---|---|
| The thing is being made | <img src="../pictures/1440-04-working.png" width="430" alt="Mockup: The thing is being made"> | <img src="1440-01-working.png" width="430" alt="Running: The thing is being made"> |
| The game is ready | <img src="../pictures/1440-05-ready.png" width="430" alt="Mockup: The game is ready"> | <img src="1440-02-ready.png" width="430" alt="Running: The game is ready"> |
| The game plays | <img src="../pictures/1440-06-playing.png" width="430" alt="Mockup: The game plays"> | <img src="1440-03-playing.png" width="430" alt="Running: The game plays"> |
| "Change something" | not in the mockup | <img src="1440-04-change.png" width="430" alt="Running: Change something"> |
| Changed, with the files | <img src="../pictures/1440-07-changed-and-files.png" width="430" alt="Mockup: Changed, with the files"> | <img src="1440-05-changed-files.png" width="430" alt="Running: Changed, with the files"> |
| A web page | <img src="../pictures/1440-12-web-page.png" width="430" alt="Mockup: A web page"> | <img src="1440-06-web-page.png" width="430" alt="Running: A web page"> |
| An answer without a page | not in the mockup | <img src="1440-07-no-page.png" width="430" alt="Running: An answer without a page"> |
| Something went wrong | not in the mockup | <img src="1440-08-failure.png" width="430" alt="Running: Something went wrong"> |
| Overdeck cannot show it here | not in the mockup | <img src="1440-09-no-viewer.png" width="430" alt="Running: Overdeck cannot show it here"> |
| The AI asks something | not in the mockup | <img src="1440-10-question.png" width="430" alt="Running: The AI asks something"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| The thing is being made | <img src="../pictures/390-04-working.png" width="220" alt="Mockup: The thing is being made"> | <img src="390-01-working.png" width="220" alt="Running: The thing is being made"> |
| The game is ready | <img src="../pictures/390-05-ready.png" width="220" alt="Mockup: The game is ready"> | <img src="390-02-ready.png" width="220" alt="Running: The game is ready"> |
| The game plays | <img src="../pictures/390-06-playing.png" width="220" alt="Mockup: The game plays"> | <img src="390-03-playing.png" width="220" alt="Running: The game plays"> |
| "Change something" | not in the mockup | <img src="390-04-change.png" width="220" alt="Running: Change something"> |
| Changed, with the files | <img src="../pictures/390-07-changed-and-files.png" width="220" alt="Mockup: Changed, with the files"> | <img src="390-05-changed-files.png" width="220" alt="Running: Changed, with the files"> |
| A web page | <img src="../pictures/390-12-web-page.png" width="220" alt="Mockup: A web page"> | <img src="390-06-web-page.png" width="220" alt="Running: A web page"> |
| An answer without a page | not in the mockup | <img src="390-07-no-page.png" width="220" alt="Running: An answer without a page"> |
| Something went wrong | not in the mockup | <img src="390-08-failure.png" width="220" alt="Running: Something went wrong"> |
| Overdeck cannot show it here | not in the mockup | <img src="390-09-no-viewer.png" width="220" alt="Running: Overdeck cannot show it here"> |
| The AI asks something | not in the mockup | <img src="390-10-question.png" width="220" alt="Running: The AI asks something"> |

## With a real account

On 2027-01-01 the built dashboard ran on a Linux computer with a home folder of its own and a real account. Claude Code
made one game and one web page. The messages were "A small game with a spaceship that catches stars" and "A web page
about my garden".

| Step | Linux | Windows | macOS |
|---|---|---|---|
| The game is made and named | after 61 s, "Star Catcher" | not tried | not tried |
| **Play** starts it beside the conversation | works | not tried | not tried |
| "Make it slower" changes it in the same place | within 18 s | not tried | not tried |
| The page is made and named | after 55 s, "My Garden" | not tried | not tried |
| **Open** gives its `file://` address to the computer | works; a stand-in took the address, so no browser opened | not tried | not tried |
| "Make it darker" changes it in the same place | within 35 s | not tried | not tried |
| The first download of the browser of Overdeck | not tried, it was there already | not tried | not tried |

On Windows the same way runs with the real Claude Code and a stand-in for its API: see "A conversation in the packed app"
in [WINDOWS.md](../../../WINDOWS.md).

| | Game | Page |
|---|---|---|
| Being made | <img src="real-game-1-working.png" width="430" alt="The real game is being made"> | <img src="real-page-1-working.png" width="430" alt="The real page is being made"> |
| Ready | <img src="real-game-2-ready.png" width="430" alt="The real game is ready"> | <img src="real-page-2-ready.png" width="430" alt="The real page is ready"> |
| Playing | <img src="real-game-3-playing.png" width="430" alt="The real game plays"> | |
| Changed | <img src="real-game-4-changed.png" width="430" alt="The real game after a change"> | <img src="real-page-4-changed.png" width="430" alt="The real page after a change"> |
