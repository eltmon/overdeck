# Step 1: the first screen, mockup and running dashboard

Pictures for #8315, the first of six steps of #8158. "Running" is the built dashboard on a new, empty home. Only the
checks of the computer and the install jobs are faked, because the computer that took the pictures has every part.

To take them again: `npm run build`, then `npx playwright test tests/pan-8315-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **The way back is in the Help menu** of the full Overdeck: "Back to the simple view".

Good to know:

- "Show everything" is only a rough outline in the mockup. The running one is the full Overdeck as it was.
- The mockup shows parts on the way on a screen of its own. That screen is a later step; here the help answer says it.
- When a part failed, the help answer offers "Try again" twice: in its step, and in the line for trouble that both
  simple screens have.

## 1440 px

| State | Mockup | Running |
|---|---|---|
| First screen | <img src="../pictures/1440-01-first-screen.png" width="430" alt="Mockup: First screen"> | <img src="1440-01-first-screen.png" width="430" alt="Running: First screen"> |
| First screen, signed in | not in the mockup | <img src="1440-02-first-screen-signed-in.png" width="430" alt="Running: First screen, signed in"> |
| Help: the account is next | <img src="../pictures/1440-10-help.png" width="430" alt="Mockup: Help: the account is next"> | <img src="1440-03-help.png" width="430" alt="Running: Help: the account is next"> |
| Help: parts on the way | <img src="../pictures/1440-13-getting-parts.png" width="430" alt="Mockup: Help: parts on the way"> | <img src="1440-04-help-parts-on-the-way.png" width="430" alt="Running: Help: parts on the way"> |
| Help: no network | not in the mockup | <img src="1440-05-help-no-network.png" width="430" alt="Running: Help: no network"> |
| Help: a part failed | not in the mockup | <img src="1440-06-help-failed.png" width="430" alt="Running: Help: a part failed"> |
| Help, signed in | not in the mockup | <img src="1440-07-help-signed-in.png" width="430" alt="Running: Help, signed in"> |
| Lost connection | not in the mockup | <img src="1440-08-lost-connection.png" width="430" alt="Running: Lost connection"> |
| Show everything | <img src="../pictures/1440-09-show-everything.png" width="430" alt="Mockup: Show everything"> | <img src="1440-09-everything.png" width="430" alt="Running: Show everything"> |
| The way back, in the Help menu | not in the mockup | <img src="1440-10-way-back.png" width="430" alt="Running: The way back, in the Help menu"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| First screen | <img src="../pictures/390-01-first-screen.png" width="220" alt="Mockup: First screen"> | <img src="390-01-first-screen.png" width="220" alt="Running: First screen"> |
| First screen, signed in | not in the mockup | <img src="390-02-first-screen-signed-in.png" width="220" alt="Running: First screen, signed in"> |
| Help: the account is next | <img src="../pictures/390-10-help.png" width="220" alt="Mockup: Help: the account is next"> | <img src="390-03-help.png" width="220" alt="Running: Help: the account is next"> |
| Help: parts on the way | <img src="../pictures/390-13-getting-parts.png" width="220" alt="Mockup: Help: parts on the way"> | <img src="390-04-help-parts-on-the-way.png" width="220" alt="Running: Help: parts on the way"> |
| Help: no network | not in the mockup | <img src="390-05-help-no-network.png" width="220" alt="Running: Help: no network"> |
| Help: a part failed | not in the mockup | <img src="390-06-help-failed.png" width="220" alt="Running: Help: a part failed"> |
| Help, signed in | not in the mockup | <img src="390-07-help-signed-in.png" width="220" alt="Running: Help, signed in"> |
| Lost connection | not in the mockup | <img src="390-08-lost-connection.png" width="220" alt="Running: Lost connection"> |
| Show everything | <img src="../pictures/390-09-show-everything.png" width="220" alt="Mockup: Show everything"> | <img src="390-09-everything.png" width="220" alt="Running: Show everything"> |
| The way back, in the Help menu | not in the mockup | <img src="390-10-way-back.png" width="220" alt="Running: The way back, in the Help menu"> |
