/**
 * PAN-7965: trace format, validator and baseline scenarios for the keyed tmux
 * delivery pilot. A trace is one schedule: each caller action releases exactly
 * one tmux request (or one Promise.all group) of src/lib/tmux-dedup.ts, and
 * each `env` action changes the world between two requests. The same format
 * carries baseline scenarios, Blood witnesses and mutation counterexamples.
 *
 * Identifiers are synthetic: callers `A` and `B`, claims `A1` (caller A,
 * attempt 1) or `seed`, pane incarnations 1, 2, ... in place of process ids.
 */

export const TRACE_SCHEMA = 'overdeck.blood-delivery.trace/1';

const READ = ['ok', 'fail'];
/** `lost-before`: the request failed and did nothing. `lost-after`: it ran, and its reply was lost. */
const WRITE = ['ok', 'lost-before', 'lost-after'];

/** Caller operations in protocol order, with the outcomes a schedule may give them. */
export const CALLER_OPS = Object.freeze({
  'read-poison': READ,
  repair: WRITE,
  'repair-verify': READ,
  'clear-poison': WRITE,
  'verify-clear': [...READ, 'stale'],
  paste: WRITE,
  'read-claim-pending': READ,
  'read-claim-terminal': READ,
  'read-target-marker': READ,
  'read-target-pane': READ,
  'read-payload-state': READ,
  'capture-composer': READ,
  repaste: WRITE,
  'read-repaste': READ,
  'read-pre-target': READ,
  'read-pre-pending': READ,
  'capture-menu': READ,
  submit: WRITE,
  'post-read': ['ok', 'fail-target', 'fail-terminal'],
  rollback: WRITE,
  'rollback-verify': READ,
});

/** Changes that no caller makes. `crash` ends every attempt in flight. */
export const ENV_OPS = Object.freeze([
  'crash',
  'pane-die',
  'pane-replace',
  'session-recreate',
  'menu-open',
  'menu-close',
  'operator-type',
  'composer-clear',
]);

export const RESULTS = Object.freeze([
  'deduplicated',
  'submitted',
  'error:marker-unverified',
  'error:target-dead',
  'error:blocked-menu',
  'error:other',
]);

export const FRESH = Object.freeze({
  pending: '',
  terminal: false,
  poison: false,
  target: 0,
  payloadState: 'unset',
});

const MARKER_KEYS = Object.keys(FRESH);
const POST_KEYS = [...MARKER_KEYS, 'incarnation', 'dead', 'menu', 'composerPayload', 'composerForeign', 'accepted'];
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function markerErrors(markers, where) {
  if (!isRecord(markers)) return [`${where} must be an object`];
  const errors = [];
  for (const key of Object.keys(markers)) if (!MARKER_KEYS.includes(key)) errors.push(`${where}.${key} is unknown`);
  if (typeof markers.pending !== 'string' || !/^(|seed|[AB][1-9])$/.test(markers.pending)) errors.push(`${where}.pending is not a synthetic claim`);
  if (typeof markers.terminal !== 'boolean') errors.push(`${where}.terminal must be boolean`);
  if (typeof markers.poison !== 'boolean') errors.push(`${where}.poison must be boolean`);
  if (!Number.isInteger(markers.target) || markers.target < 0) errors.push(`${where}.target must be a pane incarnation or 0`);
  if (!['unset', 'unverified', 'enter-attempted'].includes(markers.payloadState)) errors.push(`${where}.payloadState is unknown`);
  return errors;
}

function actionErrors(action, index) {
  const where = `actions[${index}]`;
  if (!isRecord(action)) return [`${where} must be an object`];
  const errors = [];
  if (action.seq !== index + 1) errors.push(`${where}.seq must be ${index + 1}`);
  if (action.actor === 'env') {
    if (!ENV_OPS.includes(action.op)) errors.push(`${where}.op "${action.op}" is not an env operation`);
    if (action.outcome !== undefined) errors.push(`${where} is an env action and takes no outcome`);
  } else if (action.actor === 'A' || action.actor === 'B') {
    const outcomes = Object.hasOwn(CALLER_OPS, action.op) ? CALLER_OPS[action.op] : undefined;
    if (!outcomes) errors.push(`${where}.op "${action.op}" is not a caller operation`);
    else if (!outcomes.includes(action.outcome)) errors.push(`${where}.outcome "${action.outcome}" is not valid for ${action.op}`);
  } else errors.push(`${where}.actor "${action.actor}" is unknown`);
  for (const key of Object.keys(action)) if (!['seq', 'actor', 'op', 'outcome'].includes(key)) errors.push(`${where}.${key} is unknown`);
  return errors;
}

function eventErrors(event, index) {
  const where = `expect.events[${index}]`;
  if (!isRecord(event)) return [`${where} must be an object`];
  if (event.actor !== 'A' && event.actor !== 'B') return [`${where}.actor is unknown`];
  if (event.type === 'paste') return Number.isInteger(event.incarnation) && typeof event.landed === 'boolean' ? [] : [`${where} is not a paste event`];
  if (event.type === 'enter') {
    return Number.isInteger(event.incarnation) && Number.isInteger(event.payload)
      && typeof event.foreign === 'boolean' && typeof event.menu === 'boolean' ? [] : [`${where} is not an enter event`];
  }
  if (event.type === 'result') return RESULTS.includes(event.result) ? [] : [`${where}.result is unknown`];
  return [`${where}.type "${event.type}" is unknown`];
}

/** Every problem in one trace; an empty list means valid. The order of `actions` is never repaired. */
export function traceErrors(trace) {
  if (!isRecord(trace)) return ['trace must be an object'];
  const errors = [];
  if (trace.schema !== TRACE_SCHEMA) errors.push(`schema must be ${TRACE_SCHEMA}`);
  if (typeof trace.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(trace.id)) errors.push('id must be a lowercase slug');
  if (typeof trace.title !== 'string' || trace.title === '') errors.push('title is missing');
  if (!['baseline', 'model', 'mutation'].includes(trace.origin)) errors.push('origin is unknown');
  errors.push(...markerErrors(trace.initial, 'initial'));
  if (!Array.isArray(trace.actions) || trace.actions.length === 0) errors.push('actions must be a non-empty array');
  else errors.push(...trace.actions.flatMap(actionErrors));
  if (!Array.isArray(trace.requires)) errors.push('requires must be an array');
  else {
    trace.requires.forEach((need, index) => {
      if (!isRecord(need) || !Number.isInteger(need.before) || need.before < 1 || need.before > (trace.actions?.length ?? 0) + 1) errors.push(`requires[${index}].before is not a position in the trace`);
      else if (!isRecord(need.state) || Object.keys(need.state).length === 0 || Object.keys(need.state).some((key) => !POST_KEYS.includes(key))) errors.push(`requires[${index}].state names no known field`);
    });
  }
  if (!isRecord(trace.expect) || !Array.isArray(trace.expect.events) || !isRecord(trace.expect.post)) errors.push('expect needs events and post');
  else {
    errors.push(...trace.expect.events.flatMap(eventErrors));
    if (Object.keys(trace.expect.post).length === 0) errors.push('expect.post is empty');
    for (const key of Object.keys(trace.expect.post)) if (!POST_KEYS.includes(key)) errors.push(`expect.post.${key} is unknown`);
  }
  return errors;
}

/** Validate a list of traces together. Throws with every problem; returns the same list, in the same order. */
export function assertTraces(traces) {
  const problems = [];
  const seen = new Set();
  for (const [index, trace] of traces.entries()) {
    const name = trace?.id ?? `#${index}`;
    problems.push(...traceErrors(trace).map((error) => `${name}: ${error}`));
    if (seen.has(trace?.id)) problems.push(`${name}: duplicate id`);
    seen.add(trace?.id);
  }
  if (problems.length > 0) throw new Error(`Invalid traces:\n${problems.join('\n')}`);
  return traces;
}

/** `'A paste'`, `'A paste lost-after'` or `'env crash'` become numbered actions. */
export function parseActions(lines) {
  return lines.map((line, index) => {
    const [actor, op, outcome] = line.split(' ');
    return actor === 'env' ? { seq: index + 1, actor, op } : { seq: index + 1, actor, op, outcome: outcome ?? 'ok' };
  });
}

// --- Baseline scenarios: the fake-terminal equivalents of the existing suite. ---

const steps = (actor, ops) => ops.map((op) => `${actor} ${op}`);
const FRESH_SEND = ['read-poison', 'paste', 'read-claim-pending', 'read-claim-terminal'];
const CLAIM_CHECK = [...FRESH_SEND, 'read-target-marker', 'read-target-pane', 'read-payload-state'];
const REPAIR = ['read-poison', 'repair', 'repair-verify', 'clear-poison', 'verify-clear'];
const REPAIRED_REPASTE = [...REPAIR, 'read-claim-pending', 'read-claim-terminal', 'read-target-marker', 'read-target-pane', 'read-payload-state', 'repaste', 'read-repaste'];
const PRE_SUBMIT = ['read-pre-target', 'read-pre-pending', 'capture-menu'];
const SUBMIT = [...PRE_SUBMIT, 'submit', 'post-read', 'clear-poison', 'verify-clear'];
const ROLLBACK = ['rollback', 'rollback-verify', 'clear-poison', 'verify-clear'];
const FALSE_TERMINAL = { ...FRESH, terminal: true, poison: true };

const paste = (actor, incarnation = 1, landed = true) => ({ type: 'paste', actor, incarnation, landed });
const enter = (actor, incarnation, payload, foreign = false, menu = false) => ({ type: 'enter', actor, incarnation, payload, foreign, menu });
const result = (actor, value) => ({ type: 'result', actor, result: value });
const DELIVERED = { pending: '', terminal: true, poison: false, payloadState: 'enter-attempted' };

function scenario(id, title, { initial = FRESH, actions, requires = [], events, post }) {
  return { schema: TRACE_SCHEMA, id, title, origin: 'baseline', initial, actions: parseActions(actions), requires, expect: { events, post } };
}

export const SCENARIOS = assertTraces([
  scenario('first-delivery-then-replay', 'A first delivery submits once and a replay of the key is suppressed', {
    actions: [...steps('A', [...FRESH_SEND, ...SUBMIT]), ...steps('B', FRESH_SEND)],
    requires: [{ before: 12, state: DELIVERED }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'submitted'), result('B', 'deduplicated')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('visible-claim-reused', 'A pending claim whose text is visible is reused without a second paste', {
    actions: [...steps('A', FRESH_SEND), ...steps('B', [...CLAIM_CHECK, 'capture-composer', 'read-pre-target'])],
    requires: [{ before: 5, state: { pending: 'A1', composerPayload: 1 } }],
    events: [paste('A')],
    post: { pending: 'A1', composerPayload: 1, payloadState: 'unverified' },
  }),
  scenario('menu-abort-then-repaste', 'A menu stops the submit; failed proofs change nothing; a cleared composer gets the text again', {
    actions: [
      ...steps('A', FRESH_SEND), 'env menu-open', ...steps('A', PRE_SUBMIT),
      ...steps('A', [...FRESH_SEND, 'read-target-marker', 'read-target-pane', 'read-payload-state fail']),
      ...steps('A', [...CLAIM_CHECK, 'capture-composer fail']),
      'env menu-close', 'env composer-clear',
      ...steps('A', [...CLAIM_CHECK, 'capture-composer', 'repaste lost-before']),
      ...steps('A', [...CLAIM_CHECK, 'capture-composer', 'repaste', 'read-repaste', ...SUBMIT]),
    ],
    requires: [{ before: 8, state: { menu: true, pending: 'A1' } }, { before: 26, state: { composerPayload: 0, menu: false, target: 1 } }],
    events: [
      paste('A'), result('A', 'error:blocked-menu'), result('A', 'error:marker-unverified'), result('A', 'error:marker-unverified'),
      result('A', 'error:marker-unverified'), paste('A'), enter('A', 1, 1), result('A', 'submitted'),
    ],
    post: { ...DELIVERED, target: 1, accepted: { 1: 1 } },
  }),
  scenario('legacy-claim-fails-closed', 'A claim with no payload state is neither reused nor pasted again', {
    initial: { ...FRESH, pending: 'seed', target: 1 },
    actions: steps('A', CLAIM_CHECK),
    requires: [{ before: 1, state: { pending: 'seed', payloadState: 'unset' } }],
    events: [result('A', 'error:marker-unverified')],
    post: { pending: 'seed', terminal: false, composerPayload: 0 },
  }),
  scenario('menu-capture-unavailable', 'An unreadable screen does not stop a normal submit', {
    actions: steps('A', [...FRESH_SEND, 'read-pre-target', 'read-pre-pending', 'capture-menu fail', 'submit', 'post-read', 'clear-poison', 'verify-clear']),
    requires: [{ before: 8, state: { menu: false, composerPayload: 1 } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'submitted')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('crash-before-submit', 'After a crash between paste and submit, recovery submits the first copy', {
    actions: [...steps('A', FRESH_SEND), 'env crash', ...steps('A', [...CLAIM_CHECK, 'capture-composer', ...SUBMIT]), ...steps('B', FRESH_SEND)],
    requires: [{ before: 6, state: { pending: 'A1', composerPayload: 1 } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'submitted'), result('B', 'deduplicated')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('two-concurrent-completers', 'Two callers complete the same claim at once and one Enter lands', {
    actions: [
      ...steps('A', FRESH_SEND), ...steps('B', [...CLAIM_CHECK, 'capture-composer']),
      ...PRE_SUBMIT.flatMap((op) => [`A ${op}`, `B ${op}`]), 'A submit', 'B submit', 'A post-read', 'B post-read',
      'A clear-poison', 'B clear-poison', 'A verify-clear', 'B verify-clear',
    ],
    requires: [{ before: 19, state: { pending: 'A1', terminal: false } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'submitted'), result('B', 'submitted')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('late-completer-busy-composer', 'A late completer sends no Enter into text the operator is typing', {
    actions: [
      ...steps('A', FRESH_SEND), ...steps('B', [...CLAIM_CHECK, 'capture-composer']), ...steps('A', SUBMIT),
      'env operator-type', ...steps('B', ['read-pre-target', 'read-pre-pending', 'submit', 'post-read', 'clear-poison', 'verify-clear']),
    ],
    requires: [{ before: 21, state: { ...DELIVERED, composerForeign: true } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'submitted'), result('B', 'submitted')],
    post: { ...DELIVERED, composerForeign: true, accepted: { 1: 1 } },
  }),
  scenario('pane-dies-before-submit', 'A dead pane gets no Enter; its replacement gets the text again', {
    actions: [
      ...steps('A', FRESH_SEND), 'env pane-die', ...steps('A', [...PRE_SUBMIT, 'submit', 'post-read']),
      'env pane-replace', ...steps('A', [...CLAIM_CHECK, 'repaste', 'read-repaste', ...SUBMIT]),
    ],
    requires: [{ before: 9, state: { dead: true, pending: 'A1' } }, { before: 12, state: { incarnation: 2, target: 1 } }],
    events: [paste('A'), result('A', 'error:target-dead'), paste('A', 2), enter('A', 2, 1), result('A', 'submitted')],
    post: { ...DELIVERED, target: 2, accepted: { 2: 1 } },
  }),
  scenario('pane-dies-around-enter', 'A pane that dies as it takes the Enter does not leave the key terminal', {
    actions: [
      ...steps('A', [...FRESH_SEND, ...PRE_SUBMIT, 'submit']), 'env pane-die', ...steps('A', ['post-read', ...ROLLBACK]),
      'env session-recreate', ...steps('A', [...FRESH_SEND, ...SUBMIT]),
    ],
    requires: [{ before: 10, state: { terminal: true, poison: true, dead: true } }, { before: 16, state: { incarnation: 2, pending: '' } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'error:target-dead'), paste('A', 2), enter('A', 2, 1), result('A', 'submitted')],
    post: { ...DELIVERED, target: 2, accepted: { 1: 1, 2: 1 } },
  }),
  scenario('poisoned-terminal-repaired', 'A poisoned terminal marker is repaired, then the text is delivered', {
    initial: FALSE_TERMINAL,
    actions: [...steps('A', [...REPAIRED_REPASTE, ...SUBMIT]), ...steps('B', FRESH_SEND)],
    requires: [{ before: 1, state: { terminal: true, poison: true, target: 0 } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'submitted'), result('B', 'deduplicated')],
    post: { ...DELIVERED, target: 1, accepted: { 1: 1 } },
  }),
  scenario('failed-poison-read', 'A failed poison read honours nothing and changes nothing', {
    initial: FALSE_TERMINAL,
    actions: steps('A', ['read-poison fail', ...REPAIRED_REPASTE, ...SUBMIT]),
    requires: [{ before: 2, state: { terminal: true, poison: true, composerPayload: 0 } }],
    events: [result('A', 'error:marker-unverified'), paste('A'), enter('A', 1, 1), result('A', 'submitted')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('stale-clear-after-delivery', 'A poison marker that still reads as set stops the success report', {
    actions: [...steps('A', [...FRESH_SEND, ...PRE_SUBMIT, 'submit', 'post-read', 'clear-poison', 'verify-clear stale']), ...steps('A', FRESH_SEND)],
    requires: [{ before: 11, state: DELIVERED }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'error:marker-unverified'), result('A', 'deduplicated')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('failed-pre-submit-target-read', 'An unreadable target before the submit rolls the key back; the retry sends a blank Enter', {
    actions: steps('A', [
      ...FRESH_SEND, 'read-pre-target fail', 'read-pre-pending', 'capture-menu', 'submit', 'post-read', ...ROLLBACK,
      ...CLAIM_CHECK, ...SUBMIT,
    ]),
    requires: [{ before: 14, state: { pending: 'A1', terminal: false, poison: false, payloadState: 'enter-attempted' } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'error:target-dead'), enter('A', 1, 0), result('A', 'submitted')],
    post: { ...DELIVERED, accepted: { 1: 1 } },
  }),
  scenario('crash-then-replaced-pane', 'After a crash in the submit window, a replaced pane gets the text once', {
    actions: [
      ...steps('A', [...FRESH_SEND, ...PRE_SUBMIT, 'submit']), 'env crash', 'env pane-replace',
      ...steps('A', [...REPAIRED_REPASTE, ...SUBMIT]),
    ],
    requires: [{ before: 11, state: { terminal: true, poison: true, incarnation: 2, target: 1 } }],
    events: [paste('A'), enter('A', 1, 1), paste('A', 2), enter('A', 2, 1), result('A', 'submitted')],
    post: { ...DELIVERED, target: 2, accepted: { 1: 1, 2: 1 } },
  }),
  scenario('failed-repair-verification', 'A failed read during repair keeps the poison marker', {
    initial: FALSE_TERMINAL,
    actions: steps('A', ['read-poison', 'repair', 'repair-verify fail']),
    requires: [{ before: 2, state: { terminal: true, poison: true } }],
    events: [result('A', 'error:marker-unverified')],
    post: { poison: true, composerPayload: 0 },
  }),
  scenario('failed-rollback-verification', 'A failed read during rollback keeps the poison marker', {
    actions: [...steps('A', [...FRESH_SEND, ...PRE_SUBMIT, 'submit']), 'env pane-die', ...steps('A', ['post-read', 'rollback', 'rollback-verify fail'])],
    requires: [{ before: 10, state: { terminal: true, poison: true, dead: true } }],
    events: [paste('A'), enter('A', 1, 1), result('A', 'error:marker-unverified')],
    post: { poison: true, terminal: false },
  }),
  scenario('stale-clear-during-repair', 'A poison marker that still reads as set stops the repair before any paste', {
    initial: FALSE_TERMINAL,
    actions: steps('A', ['read-poison', 'repair', 'repair-verify', 'clear-poison', 'verify-clear stale']),
    requires: [{ before: 1, state: { terminal: true, poison: true } }],
    events: [result('A', 'error:marker-unverified')],
    post: { terminal: false, poison: false, composerPayload: 0 },
  }),
]);
