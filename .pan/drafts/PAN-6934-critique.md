plan-digest: bd0c6771d81bb768e9672f07be6f3a4c8404cb50b6f660eb5b8a560a23771238

## footnote: no blocking findings

Checked the cited loops and assertions in `src/lib/overdeck/__tests__/conversation-message-rewind-snapshot.test.ts:130-179`, `tests/unit/lib/conversations/rewind-snapshots.test.ts:141-157`, and `tests/unit/lib/conversations/turn-snapshots.test.ts:189-204`. The proposed delays precede the timers registered at `src/lib/conversations/rewind-snapshots.ts:133-137` and `src/lib/conversations/turn-snapshots.ts:167-170`, and the existing `eventually()` helper advances fake time between assertions (`tests/helpers/eventually.ts:40-75`). No plan change is required.
