# PAN-8221: the single line breaks of ten answers

The change is **not confirmed in the real Google Chat**. No answer was posted to any service for this
issue: the question for a test space had no answer when the code was done, and Slack and Linear are not
connected on the machine that built it.

## Live results

| Service | Result | Date | Encoding | Reason |
| --- | --- | --- | --- | --- |
| Google Chat | pending | 2026-12-30 | two spaces before the newline | no test space was named; not confirmed in the real Google Chat |
| Slack | pending | 2026-12-30 | two spaces before the newline | not connected |
| Linear | pending | 2026-12-30 | two spaces before the newline | not connected |
| GitHub | pending | 2026-12-30 | plain newline, unchanged | gets no answers of conversations; only the question comment, covered by a test |
| Jira | pending | 2026-12-30 | plain newline, unchanged | gets no answers of conversations; only the question comment, covered by a test |

## The ten answers

The texts are in
`src/dashboard/server/services/__tests__/fixtures/line-break-answers.ts`.

- **own lines**: each line stands on its own.
- **joined**: the lines flow together as one.
- **unchanged**: Overdeck posts the text as it is, and it looks as it did before.
- **seen**: somebody saw it in the service. **derived**: it follows from the code, from a parse of the
  answer before and after the change with the dashboard's Markdown library (`remark-parse` and
  `remark-gfm`), and from CommonMark.

The cells for Google Chat, Slack and Linear show the state with the change. The one live sighting is from
before the change: in Google Chat a heading line and its text ran together (the issue).

For GitHub and Jira, the cells say what a comment with that text would show. Neither gets these answers.

| Answer | Dashboard transcript | Google Chat | Slack | Linear | GitHub | Jira |
| --- | --- | --- | --- | --- | --- | --- |
| A heading line and its text | joined (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) |
| A bold line and its text | joined (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) |
| An address | joined (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) |
| Two sentences on two lines | joined (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) |
| A quoted text of two lines | joined (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) |
| A list item with a second line | joined (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) | own lines (derived) |
| A list | own lines (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) |
| Code | own lines (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) |
| A table | own lines (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) | unchanged (derived) |
| A hard-wrapped paragraph | joined (derived) | unchanged, so joined (derived) | unchanged, so joined (derived) | unchanged, so joined (derived) | lines as wrapped (derived) | lines as wrapped (derived) |

The dashboard's transcript is not changed by this issue (PRD D-5).
