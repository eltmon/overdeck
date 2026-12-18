plan-digest: 9236ed70e3d0c0867cd4d0892c620fb6b47f357f7109256da30a2a2482156c14

## sharpens-framing: Document the pi record exception

The proposed paragraph for `docs/DASHBOARD-ARCHITECTURE.md` says “Every record type other than `assistant` and `user` is skipped.” But `src/lib/agent-enrichment.ts:608-610` processes `type: 'message'` records through `scanPiEntry` before the proposed gate, and FR-7 explicitly preserves that path. A reader could implement the documentation’s broader rule and break pi questions. Say instead that other record types are skipped **for Claude `tool_use` and `tool_result` processing**, while pi `message` records retain their separate path.
