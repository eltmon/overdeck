# Live check with the real Google Chat (WI-6)

2026-12-29, times in UTC. Machine G, connected with person A's personal account, in the space "test". Nobody else is on the list. Texts are Overdeck's own; times "seen" are read from the screen, about ±10 s, the others are from G's files.

## Connect

| Time | What happened |
| --- | --- |
| 03:02:50 | First try: GitHub answered the sign-in on overdeck.ai with 429, and the page said "GitHub refused the sign-in". The Flywheel files it. The link ran out before a second try |
| 03:14:11 | A new link |
| 03:14:25 | Connected as person A, target machine G, allowlist empty |

## In the space, person A

| Time | What happened |
| --- | --- |
| 03:16:00 seen | The app added again: "Hello, this is Overdeck. Mention me with a task to start work on your own machine." |
| 03:16:12 | Mention "fix GCC-6": G records one request, `run`, and starts the planning. Answer: "Sent to google-chat-check (PAN-7721 test)." |
| 03:16:23 to 03:16:40 | **Defect:** the thread says "Your message did not arrive." although the work had started. Known from Slack: [#7877](https://github.com/eltmon/overdeck/issues/7877) |

## Person B, not on the list

| Time | What happened | Requests on G |
| --- | --- | --- |
| before | | 1 |
| 03:17:35 seen | Mention "fix GCC-7" in the space: "Only people <person-a> has allowed can use Overdeck here. They can add you in Overdeck Settings." Everybody in the space sees this answer | 1 |
| 03:18 to 03:19 seen | **No direct message possible:** Google offers person B no "Message" for the app, and a search under "New chat" has "No results". So the refusal in a direct message cannot be tried with this app | 1 |

## The question of GCC-6

| Time | What happened |
| --- | --- |
| 03:18:08 | The plan is done, the work agent starts |
| 03:18:45 seen | G sends the card (`[google-chat-ask] … sent`). It is in person A's direct message: "GCC-6 has a question", the two options with their explanation, a field "Or write your own answer", the buttons alpha, beta and "Send my answer" |
| the same time | The thread in the space holds only: "Overdeck asked the person who started this. Only they can see it." Person B sees no card and no question |
| 03:19:20 | Click on "alpha": G records the second request, `ask_taken`, then `answered`. The agent reads "Operator answered the pending question … A: alpha" and goes on |
| 03:19:22 seen | The card in the direct message now holds only "GCC-6" and "Answered.", marked "Edited". Buttons and field are gone. It does not say which answer was given |
| 03:19:54 | Pull request 10 is opened |
| 03:20 seen | In the thread of the mention: "GCC-6: pull request opened: <link>", 4 minutes after the mention |
| 03:21:19 | The review is done, the issue is `ready`. Not merged |

## A question in the space

| Time | What happened |
| --- | --- |
| 03:20:14 | A mention that names the project and asks what a file says: the third request on G. Answer: "Sent to google-chat-check (PAN-7721 test)." |
| 03:20:24 to 03:20:35 | The conversation's answer stands in the thread, one correct sentence with its code marks. No false line here |

## In the direct message, person A

| Time | What happened |
| --- | --- |
| 03:21:25 | "fix GCC-7" without a mention: the fifth request on G, the planning starts. The false line of #7877 comes here too |
| 03:22:47 to 03:23:48 | The card in the direct message, a click on "beta": the sixth request. The agent reads "A: beta" and goes on |
| 03:24:27 to 03:24:34 | Pull request 11 is opened, and G posts its link in the direct message. Not merged |

## Stop in the space

| Time | What happened |
| --- | --- |
| 03:20:35 | A mention "fix GCC-8": the fourth request. The false line of #7877 again |
| 03:22:27 | The work agent starts; G sends its card before 03:22:53. Nobody clicks it |
| 03:24:22 | "stop" in the thread: the seventh request, `stop_queued`, then `issue_stopped` |
| 03:24:27 | The agent is stopped, its workspace is kept. A moment later G closes the card (`elsewhere`) |
