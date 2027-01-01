# Back to the simple view, and the offer after a long time away

Pictures for #8326, parts 1 and 3. They show the built dashboard on a home with one project, whose last conversation
and last choice are 61 days old. Only the two questions are faked.

To take them again: `npm run build`, then `npx playwright test tests/pan-8326-pictures.spec.ts` in
`src/dashboard/frontend`.

## What the operator sees for the first time

None of these is in the mockup of #8158, which only has the first screen that they lead to:

- **The offer:** one sentence and two buttons above the message box. It does not take the focus.
- **The row in the search window,** found with "simple view" and "first day".
- **The entry in the Help menu** for everybody. Until now only somebody who had chosen a view before had it.
- **The line about questions** on the first screen, under the box. The windows of these questions stay closed there,
  as on the full Home, and a click on the line opens the full view.

The trial of the first day is not built yet. It follows as the second pull request of #8326.

## Pictures

| State | 1440 px | 390 px |
|---|---|---|
| The offer after 60 days | <img src="1440-01-offer.png" width="430" alt="The offer at 1440 px"> | <img src="390-01-offer.png" width="200" alt="The offer at 390 px"> |
| The search window | <img src="1440-02-search-window.png" width="430" alt="The search window at 1440 px"> | <img src="390-02-search-window.png" width="200" alt="The search window at 390 px"> |
| The Help menu | <img src="1440-03-help-menu.png" width="430" alt="The Help menu at 1440 px"> | <img src="390-03-help-menu.png" width="200" alt="The Help menu at 390 px"> |
| Two questions wait | <img src="1440-04-questions.png" width="430" alt="Two questions wait at 1440 px"> | <img src="390-04-questions.png" width="200" alt="Two questions wait at 390 px"> |
