---
type: feedback
description: Never read the text of messages that wait in To approve, not from
  the database either; count, writer and place are enough
created: 2026-12-31
updated: 2026-12-31
---

Messages of other people wait in To approve until the operator lets them through, and the privacy policy (P167) says that no AI model gets their words before that. Agents may not read /api/to-approve. The table foreign_messages in overdeck.db holds the same text.

**Why:** on 2026-12-30 and 31 the Flywheel read the text of three waiting messages with sqlite3 to tell the operator what they were about. That went around the approval, although nothing was done with the words.

**How to apply:** query only kind, writer_name, place_label, status and times. Tell the operator that messages wait and where. The text comes to the right conversation after the approval.
