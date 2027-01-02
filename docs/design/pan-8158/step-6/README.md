# Step 6: the next day shows what was made, mockup and running dashboard

Pictures for #8320, the last of six steps of #8158. "Running" is the built dashboard on a new, empty home with a stand-in
program in place of Claude Code. The stand-in made the game and the garden page. The test wrote the other pages, to fill
the list. The real browser of Overdeck took every picture in a tile. No real account was used.

To take them again: `npm run build`, then `npx playwright test tests/pan-8320-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **The picture is the page as it opens**, so a game shows its first screen, here "Press Enter to start". The mockup drew
  a game that runs.
- **The whole tile is one link**, and its button is only the look of it. So the Tab key and a screen reader meet one
  thing for each tile.
- **"Play" in the list opens the game, and "Play" beside it starts it**, as in the mockup.
- **"Make something else" is new**, at the top right of the conversation. Without it nobody in the desktop app gets back
  to Home, because that window has no Back button.
- **States that the mockup lacks** have pictures too, because they happen: more than six things, one that is being made,
  one with a question, one without a picture, and folders that were deleted.

## Words that nobody has approved yet

The mockup gave "Welcome back.", "What would you like to make?", "Made so far", "Made yesterday", "Play" and "Kept on this
computer". The plan added these:

- Other days: "Made today", "Made on Monday" for 2 to 6 days, "Made on January 3" for older ones, and "Made on January 3,
  2026" in another year.
- An answer without a page: "Started yesterday", with the button "Open".
- A question: "It has a question for you", with the button "Answer".
- The button "Show more".
- The link "Make something else".
- From another computer: "Kept on the computer that Overdeck runs on", as in "Show the files".

## 1440 px

| State | Mockup | Running |
|---|---|---|
| The next day, one thing | <img src="../pictures/1440-08-next-day.png" width="430" alt="Mockup: The next day, one thing"> | <img src="1440-01-next-day.png" width="430" alt="Running: The next day, one thing"> |
| Seven things | not in the mockup | <img src="1440-02-seven.png" width="430" alt="Running: Seven things"> |
| "Show more" | not in the mockup | <img src="1440-03-seven-more.png" width="430" alt="Running: Show more"> |
| One is being made | not in the mockup | <img src="1440-04-being-made.png" width="430" alt="Running: One is being made"> |
| One has a question | not in the mockup | <img src="1440-05-question.png" width="430" alt="Running: One has a question"> |
| No picture | not in the mockup | <img src="1440-06-no-picture.png" width="430" alt="Running: No picture"> |
| The other folders are gone | not in the mockup | <img src="1440-07-folder-gone.png" width="430" alt="Running: The other folders are gone"> |
| Nothing was made yet | <img src="../pictures/1440-01-first-screen.png" width="430" alt="Mockup: Nothing was made yet"> | <img src="1440-08-no-things.png" width="430" alt="Running: Nothing was made yet"> |
| The way back to Home | <img src="../pictures/1440-05-ready.png" width="430" alt="Mockup: The way back to Home"> | <img src="1440-09-way-back.png" width="430" alt="Running: The way back to Home"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| The next day, one thing | <img src="../pictures/390-08-next-day.png" width="220" alt="Mockup: The next day, one thing"> | <img src="390-01-next-day.png" width="220" alt="Running: The next day, one thing"> |
| Seven things | not in the mockup | <img src="390-02-seven.png" width="220" alt="Running: Seven things"> |
| "Show more" | not in the mockup | <img src="390-03-seven-more.png" width="220" alt="Running: Show more"> |
| One is being made | not in the mockup | <img src="390-04-being-made.png" width="220" alt="Running: One is being made"> |
| One has a question | not in the mockup | <img src="390-05-question.png" width="220" alt="Running: One has a question"> |
| No picture | not in the mockup | <img src="390-06-no-picture.png" width="220" alt="Running: No picture"> |
| The other folders are gone | not in the mockup | <img src="390-07-folder-gone.png" width="220" alt="Running: The other folders are gone"> |
| Nothing was made yet | <img src="../pictures/390-01-first-screen.png" width="220" alt="Mockup: Nothing was made yet"> | <img src="390-08-no-things.png" width="220" alt="Running: Nothing was made yet"> |
| The way back to Home | <img src="../pictures/390-05-ready.png" width="220" alt="Mockup: The way back to Home"> | <img src="390-09-way-back.png" width="220" alt="Running: The way back to Home"> |
