plan-digest: 95eea19167f892f18c41acf4d77e48ccbb0295e0d98f6a999d14d80c1ac3ed7a

## sharpens-framing: `agent_id` still marks subagent hooks

NFR-2 and D-2 of `.pan/drafts/PAN-6287.md` say a body `agent_id` is ignored. In `src/dashboard/server/routes/hooks.ts`, lines 145 and 204, the turn and session-start handlers call `isSubagentHookPayload` before they resolve identity; `src/lib/memory/subagent-filter.ts`, lines 5–8, treats any nonempty `agent_id` as a subagent marker. Those requests still return the subagent no-op response, as D-6 implicitly recognizes. Change NFR-2 and D-2 to say `agent_id` is ignored **for memory identity** while retaining its existing subagent behavior on turn and session/start. Keep the inject test for foreign `agent_id`, since inject has no subagent filter.
