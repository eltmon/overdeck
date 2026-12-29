# PAN-6604: open facts (2026-12-29)

| Fact | Answer | How it was seen |
| --- | --- | --- |
| Does one mention arrive as two events? | **Yes inside a thread, no at the top level.** The Worker drops the second one | A mention in the AC-1 thread at 00:28:52 gave two `slack-events` lines, `forwarded` and `duplicate`; the agent got one message. The top-level mentions gave one line that is not `ignored` |
| Does a click carry `message.thread_ts`? | **Yes** | The click on the project button in `slk-open` (00:26:31) went on in the same thread |
| Is the Messages tab needed for a direct message? | **Yes** | Switched off at 02:50:34 in the console: the conversation had no text box and only the tab "About". Switched on again at 02:50:49, and the manifest was compared again: 17 of 17 equal |
| What does `auth.test` answer after the app is removed? | **`account_inactive`**, which is in `DEAD_TOKEN_CODES` | `ok` at 02:51:37, removed in Slack at 02:52:52, `account_inactive` at 02:52:55. Slack also sent two events, the Worker deleted the installation at 02:52:54, and it was gone from the list at 02:52:56 (limit: 2 minutes) |
| How does Slack show `<` in the permission message? | **Literally.** No mention and no link, inside a code block | Direct message `1798504520.339199`: `<@U1>`, `&` and `<https://example.com\|x>` were plain text |

## Seconds from the mention to the first post

| Mention | First post | Seconds |
| --- | --- | --- |
| `1798503769.179589` | `1798503769.686219` | 0.51 |
| `1798503858.488909` (AC-1) | `1798503859.074509` | 0.59 |
| `1798503914.194509` | `1798503914.675829` | 0.48 |
| `1798503928.573259` | `1798503929.350599` | 0.78 |
| `1798504037.216479` | `1798504037.846039` | 0.63 |
| `1798504294.821229` | `1798504295.430759` | 0.61 |
| `1798504497.715469` | `1798504498.220769` | 0.51 |
| `1798504639.019189` (offline) | `1798504639.467299` | 0.45 |
| `1798504740.497959` (offline) | `1798504741.037639` | 0.54 |

All nine are under the 3-second target.
