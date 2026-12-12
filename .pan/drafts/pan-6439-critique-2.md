plan-digest: ebad7510760b41d8893998f43d08b1b0954de95974421bb44b6b1b09f53239c1

## blocks-the-design: PTY budget checks the old buffer

PRD work item 18, step 3 (`.pan/drafts/pan-6439.md:983-999`) tests a ready socket's `bufferedAmount` before `client.send(combined)`, without adding the outgoing frame. For example, a 7 MiB socket backlog accepts a 2 MiB frame and becomes 9 MiB behind; if output stops, no later flush closes it. The same step counts queued strings with `combined.length`, although `ws` reports `bufferedAmount` in bytes, so non-ASCII terminal output can exceed the stated 8 MiB budget before `pendingSize` does. `flushHubOutput` sends the entire combined frame at `src/dashboard/server/pty-hub.ts:65-83`. Count queued output in UTF-8 bytes and check `client.bufferedAmount + Buffer.byteLength(combined, 'utf8')` before sending; test a final frame that crosses the limit and multibyte output.

## blocks-the-design: PTY chunk cap still drops output

PRD work item 18, step 3 (`.pan/drafts/pan-6439.md:990-995`) retains the `MAX_PENDING_CHUNKS` splice. `src/dashboard/server/pty-hub.ts:75-80` confirms that this removes old output for a client awaiting its snapshot. A client can receive more than 5,000 small coalesced chunks while staying below 8 MiB, so the plan silently drops bytes even though its non-goal says to terminate slow clients instead of dropping chunks. Replace the splice with termination when the chunk cap is reached, or remove the cap after enforcing the byte budget. Add a below-8-MiB, over-5,000-chunk test.

## blocks-the-design: JSON copy loses an own property

PRD work item 11 (`.pan/drafts/pan-6439.md:720-766`) copies object fields with `const out = {}` and `out[key] = copy`, but an own `"__proto__"` key from a JSON payload changes `out`'s prototype instead of creating an own field. I reran this with `node -e`: for `JSON.parse('{"__proto__":{"p":1},"v":2}')`, the proposed assignment produces `JSON.stringify(out) === '{"v":2}'`, `Object.hasOwn(out, '__proto__') === false`, and `out.p === 1`; the input serializes with both keys. `emitOnly` currently uses `JSON.parse(JSON.stringify(...))` at `src/dashboard/server/event-store.ts:458-469`, so this would silently change event payloads. Define copied keys as own data properties, including `"__proto__"`, and add a JSON-equivalence test for that key.
