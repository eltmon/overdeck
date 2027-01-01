# Step 2: which account, mockup and running dashboard

Pictures for #8316, the second of six steps of #8158. "Running" is the built dashboard on a new, empty home with
stand-in programs, in which nobody is signed in. What the message waits for, the checks and the install jobs are faked,
so that each state stands still. The last picture is a real conversation. No real account was used.

To take them again: `npm run build`, then `npx playwright test tests/pan-8316-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **"Show everything" stands on every screen** that holds a message. It opens the conversation with the message.
- **"Use another account" stands on more screens**: at the sign-in, while the parts load, and after a failed start. It
  goes away as soon as the message may have gone out.
- **The sign-in is today's window.** The mockup's screen "Now finish in your browser" is a later step.
- **The states that the mockup lacks** have pictures too: no network, a connection that may cost money, parts that need
  an OK, a failed start, a message that may have arrived, and a computer on which only one account works.

Good to know:

- "Overdeck needs one more thing" comes for what the simple view cannot solve, for example a program path in the settings
  that does not work.
- A new Google account costs nothing. Whether it is enough depends on the country and the age, so the screen says "may".

## 1440 px

| State | Mockup | Running |
|---|---|---|
| First screen | <img src="../pictures/1440-01-first-screen.png" width="430" alt="Mockup: First screen"> | <img src="1440-01-first-screen.png" width="430" alt="Running: First screen"> |
| The question | <img src="../pictures/1440-02-which-account.png" width="430" alt="Mockup: The question"> | <img src="1440-02-which-account.png" width="430" alt="Running: The question"> |
| "I have none of these" | <img src="../pictures/1440-11-no-account.png" width="430" alt="Mockup: I have none of these"> | <img src="1440-03-no-account.png" width="430" alt="Running: I have none of these"> |
| Only one account works on this computer | not in the mockup | <img src="1440-04-only-one-account.png" width="430" alt="Running: Only one account works on this computer"> |
| Sign in | <img src="../pictures/1440-03-finish-in-browser.png" width="430" alt="Mockup: Sign in"> | <img src="1440-05-sign-in.png" width="430" alt="Running: Sign in"> |
| Parts on the way | <img src="../pictures/1440-13-getting-parts.png" width="430" alt="Mockup: Parts on the way"> | <img src="1440-06-getting-parts.png" width="430" alt="Running: Parts on the way"> |
| Parts on the way, no network | not in the mockup | <img src="1440-07-getting-parts-no-network.png" width="430" alt="Running: Parts on the way, no network"> |
| Parts that need an OK | not in the mockup | <img src="1440-08-parts-need-your-ok.png" width="430" alt="Running: Parts that need an OK"> |
| Parts, and a connection that may cost money | not in the mockup | <img src="1440-09-parts-connection-costs-money.png" width="430" alt="Running: Parts, and a connection that may cost money"> |
| The moment before the message goes out | not in the mockup | <img src="1440-10-one-moment.png" width="430" alt="Running: The moment before the message goes out"> |
| A start that failed | not in the mockup | <img src="1440-11-did-not-work.png" width="430" alt="Running: A start that failed"> |
| The message may have arrived | not in the mockup | <img src="1440-12-may-have-arrived.png" width="430" alt="Running: The message may have arrived"> |
| Something that only the full view can solve | not in the mockup | <img src="1440-13-one-more-thing.png" width="430" alt="Running: Something that only the full view can solve"> |
| Help, before the choice | <img src="../pictures/1440-10-help.png" width="430" alt="Mockup: Help, before the choice"> | <img src="1440-14-help.png" width="430" alt="Running: Help, before the choice"> |
| Help: "Choose your account" | not in the mockup | <img src="1440-15-help-which-account.png" width="430" alt="Running: Help: Choose your account"> |
| Help, after the choice | not in the mockup | <img src="1440-16-help-account-chosen.png" width="430" alt="Running: Help, after the choice"> |
| "Show everything" while the message waits | not in the mockup | <img src="1440-17-conversation.png" width="430" alt="Running: Show everything while the message waits"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| First screen | <img src="../pictures/390-01-first-screen.png" width="220" alt="Mockup: First screen"> | <img src="390-01-first-screen.png" width="220" alt="Running: First screen"> |
| The question | <img src="../pictures/390-02-which-account.png" width="220" alt="Mockup: The question"> | <img src="390-02-which-account.png" width="220" alt="Running: The question"> |
| "I have none of these" | <img src="../pictures/390-11-no-account.png" width="220" alt="Mockup: I have none of these"> | <img src="390-03-no-account.png" width="220" alt="Running: I have none of these"> |
| Only one account works on this computer | not in the mockup | <img src="390-04-only-one-account.png" width="220" alt="Running: Only one account works on this computer"> |
| Sign in | <img src="../pictures/390-03-finish-in-browser.png" width="220" alt="Mockup: Sign in"> | <img src="390-05-sign-in.png" width="220" alt="Running: Sign in"> |
| Parts on the way | <img src="../pictures/390-13-getting-parts.png" width="220" alt="Mockup: Parts on the way"> | <img src="390-06-getting-parts.png" width="220" alt="Running: Parts on the way"> |
| Parts on the way, no network | not in the mockup | <img src="390-07-getting-parts-no-network.png" width="220" alt="Running: Parts on the way, no network"> |
| Parts that need an OK | not in the mockup | <img src="390-08-parts-need-your-ok.png" width="220" alt="Running: Parts that need an OK"> |
| Parts, and a connection that may cost money | not in the mockup | <img src="390-09-parts-connection-costs-money.png" width="220" alt="Running: Parts, and a connection that may cost money"> |
| The moment before the message goes out | not in the mockup | <img src="390-10-one-moment.png" width="220" alt="Running: The moment before the message goes out"> |
| A start that failed | not in the mockup | <img src="390-11-did-not-work.png" width="220" alt="Running: A start that failed"> |
| The message may have arrived | not in the mockup | <img src="390-12-may-have-arrived.png" width="220" alt="Running: The message may have arrived"> |
| Something that only the full view can solve | not in the mockup | <img src="390-13-one-more-thing.png" width="220" alt="Running: Something that only the full view can solve"> |
| Help, before the choice | <img src="../pictures/390-10-help.png" width="220" alt="Mockup: Help, before the choice"> | <img src="390-14-help.png" width="220" alt="Running: Help, before the choice"> |
| Help: "Choose your account" | not in the mockup | <img src="390-15-help-which-account.png" width="220" alt="Running: Help: Choose your account"> |
| Help, after the choice | not in the mockup | <img src="390-16-help-account-chosen.png" width="220" alt="Running: Help, after the choice"> |
| "Show everything" while the message waits | not in the mockup | <img src="390-17-conversation.png" width="220" alt="Running: Show everything while the message waits"> |
