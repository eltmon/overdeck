# Step 3: signing in happens in the browser, mockup and running dashboard

Pictures for #8317, the third of six steps of #8158. The last four of each width, with the field for a code, are from
#8447. "Running" is the built dashboard on a new, empty home with stand-in programs, in which nobody is signed in. How
far the sign-in is, and what the message waits for, are faked, so that each state stands still. The conversation is a
real one. No real account was used. The codes in the pictures are made up.

To take them again: `npm run build`, then `npx playwright test tests/pan-8317-pictures.spec.ts` in
`src/dashboard/frontend`.

## What differs from the mockup

- **One more line stands under the buttons:** "Did you close the page, or use the wrong account? Open the page again."
  After a click on **Open the page again** it says "The page is open again."
- **"Show everything" stands on every screen** that holds a message, as in step 2.
- **The states that the mockup lacks** have pictures too: no internet connection, a link and a code, a question of the
  sign-in, a sign-in that failed, one that nobody finished, and the same states in a waiting conversation.

## Words that nobody has approved yet

The plan gave most of the words. These were added while building:

- Help, after a failed sign-in: "Open the page again, and use the account that you want for Overdeck. After that, you
  say what you want to make."
- Help, after ten minutes: "Overdeck stopped waiting after ten minutes."
- A sign-in with a code that failed, or without an internet connection, names **Get a new code** in place of **Open the
  page again**.
- A code that is not there yet: "One moment. Overdeck is getting ready."
- A question of the sign-in without an internet connection: "There is no internet connection right now."
- #8447: "Open this page, sign in, and copy the code that it shows:", "Your idea is saved. Get a new code, and type it in
  here.", and in a conversation "Open this page, sign in, and copy the code:".

## 1440 px

| State | Mockup | Running |
|---|---|---|
| Before the page opens, for example after a restart | not in the mockup | <img src="1440-01-sign-in.png" width="430" alt="Running: Before the page opens, for example after a restart"> |
| Finish in the browser | <img src="../pictures/1440-03-finish-in-browser.png" width="430" alt="Mockup: Finish in the browser"> | <img src="1440-02-finish-in-browser.png" width="430" alt="Running: Finish in the browser"> |
| After "Open the page again" | not in the mockup | <img src="1440-03-opened-again.png" width="430" alt="Running: After Open the page again"> |
| No internet connection | not in the mockup | <img src="1440-04-no-network.png" width="430" alt="Running: No internet connection"> |
| ChatGPT without a screen: a link and a code | not in the mockup | <img src="1440-05-link-and-code.png" width="430" alt="Running: ChatGPT without a screen: a link and a code"> |
| The sign-in asks something | not in the mockup | <img src="1440-06-question.png" width="430" alt="Running: The sign-in asks something"> |
| The sign-in failed or was refused | not in the mockup | <img src="1440-07-did-not-work.png" width="430" alt="Running: The sign-in failed or was refused"> |
| Nothing for ten minutes | not in the mockup | <img src="1440-08-nothing-came-back.png" width="430" alt="Running: Nothing for ten minutes"> |
| Signed in, before the message goes out | not in the mockup | <img src="1440-09-one-moment.png" width="430" alt="Running: Signed in, before the message goes out"> |
| Help: finish in the browser | not in the mockup | <img src="1440-10-help-finish-in-browser.png" width="430" alt="Running: Help: finish in the browser"> |
| Help: the sign-in failed | not in the mockup | <img src="1440-11-help-did-not-work.png" width="430" alt="Running: Help: the sign-in failed"> |
| A waiting conversation, after "Show everything" | not in the mockup | <img src="1440-12-conversation.png" width="430" alt="Running: A waiting conversation, after Show everything"> |
| Conversation: finish in the browser | not in the mockup | <img src="1440-13-conversation-finish-in-browser.png" width="430" alt="Running: Conversation: finish in the browser"> |
| Conversation: no internet connection | not in the mockup | <img src="1440-14-conversation-no-network.png" width="430" alt="Running: Conversation: no internet connection"> |
| Conversation: a link and a code | not in the mockup | <img src="1440-15-conversation-link-and-code.png" width="430" alt="Running: Conversation: a link and a code"> |
| Conversation: the sign-in asks something | not in the mockup | <img src="1440-16-conversation-question.png" width="430" alt="Running: Conversation: the sign-in asks something"> |
| Conversation: the sign-in failed | not in the mockup | <img src="1440-17-conversation-did-not-work.png" width="430" alt="Running: Conversation: the sign-in failed"> |
| Conversation: nothing for ten minutes | not in the mockup | <img src="1440-18-conversation-nothing-came-back.png" width="430" alt="Running: Conversation: nothing for ten minutes"> |
| Conversation: signed in | not in the mockup | <img src="1440-19-conversation-one-moment.png" width="430" alt="Running: Conversation: signed in"> |
| Claude or Google without a screen: a link and a field | not in the mockup | <img src="1440-20-link-and-field.png" width="430" alt="Running: Claude or Google without a screen: a link and a field"> |
| The code did not work | not in the mockup | <img src="1440-21-code-did-not-work.png" width="430" alt="Running: The code did not work"> |
| Conversation: a link and a field | not in the mockup | <img src="1440-22-conversation-link-and-field.png" width="430" alt="Running: Conversation: a link and a field"> |
| Conversation: the code did not work | not in the mockup | <img src="1440-23-conversation-code-did-not-work.png" width="430" alt="Running: Conversation: the code did not work"> |

## 390 px

| State | Mockup | Running |
|---|---|---|
| Before the page opens, for example after a restart | not in the mockup | <img src="390-01-sign-in.png" width="220" alt="Running: Before the page opens, for example after a restart"> |
| Finish in the browser | <img src="../pictures/390-03-finish-in-browser.png" width="220" alt="Mockup: Finish in the browser"> | <img src="390-02-finish-in-browser.png" width="220" alt="Running: Finish in the browser"> |
| After "Open the page again" | not in the mockup | <img src="390-03-opened-again.png" width="220" alt="Running: After Open the page again"> |
| No internet connection | not in the mockup | <img src="390-04-no-network.png" width="220" alt="Running: No internet connection"> |
| ChatGPT without a screen: a link and a code | not in the mockup | <img src="390-05-link-and-code.png" width="220" alt="Running: ChatGPT without a screen: a link and a code"> |
| The sign-in asks something | not in the mockup | <img src="390-06-question.png" width="220" alt="Running: The sign-in asks something"> |
| The sign-in failed or was refused | not in the mockup | <img src="390-07-did-not-work.png" width="220" alt="Running: The sign-in failed or was refused"> |
| Nothing for ten minutes | not in the mockup | <img src="390-08-nothing-came-back.png" width="220" alt="Running: Nothing for ten minutes"> |
| Signed in, before the message goes out | not in the mockup | <img src="390-09-one-moment.png" width="220" alt="Running: Signed in, before the message goes out"> |
| Help: finish in the browser | not in the mockup | <img src="390-10-help-finish-in-browser.png" width="220" alt="Running: Help: finish in the browser"> |
| Help: the sign-in failed | not in the mockup | <img src="390-11-help-did-not-work.png" width="220" alt="Running: Help: the sign-in failed"> |
| A waiting conversation, after "Show everything" | not in the mockup | <img src="390-12-conversation.png" width="220" alt="Running: A waiting conversation, after Show everything"> |
| Conversation: finish in the browser | not in the mockup | <img src="390-13-conversation-finish-in-browser.png" width="220" alt="Running: Conversation: finish in the browser"> |
| Conversation: no internet connection | not in the mockup | <img src="390-14-conversation-no-network.png" width="220" alt="Running: Conversation: no internet connection"> |
| Conversation: a link and a code | not in the mockup | <img src="390-15-conversation-link-and-code.png" width="220" alt="Running: Conversation: a link and a code"> |
| Conversation: the sign-in asks something | not in the mockup | <img src="390-16-conversation-question.png" width="220" alt="Running: Conversation: the sign-in asks something"> |
| Conversation: the sign-in failed | not in the mockup | <img src="390-17-conversation-did-not-work.png" width="220" alt="Running: Conversation: the sign-in failed"> |
| Conversation: nothing for ten minutes | not in the mockup | <img src="390-18-conversation-nothing-came-back.png" width="220" alt="Running: Conversation: nothing for ten minutes"> |
| Conversation: signed in | not in the mockup | <img src="390-19-conversation-one-moment.png" width="220" alt="Running: Conversation: signed in"> |
| Claude or Google without a screen: a link and a field | not in the mockup | <img src="390-20-link-and-field.png" width="220" alt="Running: Claude or Google without a screen: a link and a field"> |
| The code did not work | not in the mockup | <img src="390-21-code-did-not-work.png" width="220" alt="Running: The code did not work"> |
| Conversation: a link and a field | not in the mockup | <img src="390-22-conversation-link-and-field.png" width="220" alt="Running: Conversation: a link and a field"> |
| Conversation: the code did not work | not in the mockup | <img src="390-23-conversation-code-did-not-work.png" width="220" alt="Running: Conversation: the code did not work"> |
