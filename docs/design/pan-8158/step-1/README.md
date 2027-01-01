# Step 1: the first screen, mockup and running dashboard

Pictures for #8315, the first of six steps of #8158. "Running" is the built dashboard on a new, empty home. Only the
checks of the computer and the install jobs are faked, because the computer that took the pictures has every part.

To take them again: `npm run build`, then `npx playwright test tests/pan-8315-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **"Back to the simple view" stands on Home**, beside "How can I help you?", and not in the bar at the top. It is there
  for somebody who pressed "Show everything", until there is a project. The Help menu has it too, and keeps it.
- **One account for now.** The mockup lets a person choose between Claude, ChatGPT and Google. That choice is step 2
  (#8316). Until then the line says "You need a Claude account. We ask for it next.", and the button of the help answer
  says "Sign in to Claude". Step 2 changes both back to the words of the mockup.
- **The help answer has "Go back"** beside the blue button. The Back button of the browser leads to the first screen too.

Good to know:

- "Show everything" is only a rough outline in the mockup. The running one is the full Overdeck as it was.
- The mockup shows parts on the way on a screen of its own. That screen is a later step; here the help answer says it.
- While the parts are on the way, the last step says "You can do this now", because the blue button leads to the box.
- When a part failed, "Try again" stands in its step of the help answer. The first screen shows no steps, so there the
  line under the box has the button.

## 1440 px

| State | Mockup | Running |
|---|---|---|
| First screen | <img src="../pictures/1440-01-first-screen.png" width="430" alt="Mockup: First screen"> | <img src="1440-01-first-screen.png" width="430" alt="Running: First screen"> |
| First screen, signed in | not in the mockup | <img src="1440-02-first-screen-signed-in.png" width="430" alt="Running: First screen, signed in"> |
| Help: the account is next | <img src="../pictures/1440-10-help.png" width="430" alt="Mockup: Help: the account is next"> | <img src="1440-03-help.png" width="430" alt="Running: Help: the account is next"> |
| Help: parts on the way | <img src="../pictures/1440-13-getting-parts.png" width="430" alt="Mockup: Help: parts on the way"> | <img src="1440-04-help-parts-on-the-way.png" width="430" alt="Running: Help: parts on the way"> |
| Help: no network | not in the mockup | <img src="1440-05-help-no-network.png" width="430" alt="Running: Help: no network"> |
| Help: a part failed | not in the mockup | <img src="1440-06-help-failed.png" width="430" alt="Running: Help: a part failed"> |
| Help: a connection that may cost money | not in the mockup | <img src="1440-11-help-connection-costs-money.png" width="430" alt="Running: Help: a connection that may cost money"> |
| Help: something is missing | not in the mockup | <img src="1440-12-help-something-missing.png" width="430" alt="Running: Help: something is missing"> |
| Help, signed in | not in the mockup | <img src="1440-07-help-signed-in.png" width="430" alt="Running: Help, signed in"> |
| Lost connection | not in the mockup | <img src="1440-08-lost-connection.png" width="430" alt="Running: Lost connection"> |
| Show everything | <img src="../pictures/1440-09-show-everything.png" width="430" alt="Mockup: Show everything"> | <img src="1440-09-everything.png" width="430" alt="Running: Show everything"> |
| The way back in the Help menu | not in the mockup | <img src="1440-10-way-back.png" width="430" alt="Running: The way back in the Help menu"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| First screen | <img src="../pictures/390-01-first-screen.png" width="220" alt="Mockup: First screen"> | <img src="390-01-first-screen.png" width="220" alt="Running: First screen"> |
| First screen, signed in | not in the mockup | <img src="390-02-first-screen-signed-in.png" width="220" alt="Running: First screen, signed in"> |
| Help: the account is next | <img src="../pictures/390-10-help.png" width="220" alt="Mockup: Help: the account is next"> | <img src="390-03-help.png" width="220" alt="Running: Help: the account is next"> |
| Help: parts on the way | <img src="../pictures/390-13-getting-parts.png" width="220" alt="Mockup: Help: parts on the way"> | <img src="390-04-help-parts-on-the-way.png" width="220" alt="Running: Help: parts on the way"> |
| Help: no network | not in the mockup | <img src="390-05-help-no-network.png" width="220" alt="Running: Help: no network"> |
| Help: a part failed | not in the mockup | <img src="390-06-help-failed.png" width="220" alt="Running: Help: a part failed"> |
| Help: a connection that may cost money | not in the mockup | <img src="390-11-help-connection-costs-money.png" width="220" alt="Running: Help: a connection that may cost money"> |
| Help: something is missing | not in the mockup | <img src="390-12-help-something-missing.png" width="220" alt="Running: Help: something is missing"> |
| Help, signed in | not in the mockup | <img src="390-07-help-signed-in.png" width="220" alt="Running: Help, signed in"> |
| Lost connection | not in the mockup | <img src="390-08-lost-connection.png" width="220" alt="Running: Lost connection"> |
| Show everything | <img src="../pictures/390-09-show-everything.png" width="220" alt="Mockup: Show everything"> | <img src="390-09-everything.png" width="220" alt="Running: Show everything"> |
| The way back in the Help menu | not in the mockup | <img src="390-10-way-back.png" width="220" alt="Running: The way back in the Help menu"> |
