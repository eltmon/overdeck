/** What GET /api/backlog/issue-state answers, for tests that press a Start: nothing holds the issue back unless they say so. */
export const pickupStateAnswer = (more: Record<string, unknown> = {}, state: Record<string, unknown> = {}) => Response.json({
  issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, constraint: null, constraintUnread: false,
  state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto', ...state },
  ...more,
});
