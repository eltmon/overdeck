/**
 * PAN-8105: trace format, validator and rules for the keyed supervisor exercise.
 *
 * A trace is one schedule. Each action releases one hold point of the real code
 * or changes the world between two of them; no action names a time. `A1` is
 * caller A, attempt 1: each `start` opens the next attempt of its caller. A copy
 * of the message belongs to the attempt that typed or pasted it.
 *
 * `ok` never forces a result. It lets the world answer: a connection to an
 * absent socket path fails, and a pane with an open menu echoes nothing.
 */

export const TRACE_SCHEMA = 'overdeck.blood-supervisor.trace/1';
/** Label of a trace that shows an API contract and is no finding. */
export const API_CONTRACT = 'api-contract';

const CALLER_OPS = {
  /** Guard and permission check, up to the token read. */
  start: ['ok'],
  token: ['ok', 'fail'],
  connect: ['ok', 'refused', 'undelivered'],
  /** The supervisor wrote its reply; the caller gets it or a reset. */
  reply: ['ok', 'lost'],
  /** The deadline of the caller passes. */
  timeout: ['ok'],
  /** The whole keyed tmux delivery. */
  fallback: ['ok'],
};

/** Every actor with its operations and their outcomes. An env action takes no outcome. */
export const ACTORS = Object.freeze({
  A: CALLER_OPS,
  B: CALLER_OPS,
  S: {
    /** `missing`: the pane shows no echo for this injection, so both windows end in a purge. */
    echo: ['ok', 'missing'],
    /** `stale`: the screen from before the Enter. `fail`: the screen cannot be read. */
    presence: ['ok', 'stale', 'fail'],
  },
  env: Object.fromEntries(
    ['socket-missing', 'socket-back', 'menu-open', 'menu-close', 'dashboard-restart', 'new-supervisor'].map((op) => [op, null]),
  ),
});

export const METHODS = ['auto', 'supervisor'];
export const REPLIES = ['injected', 'deduplicated', 'failed'];
/** What a caller was told. The first three carry `ok: true`; the others are errors. */
export const TOLD_OK = ['delivered', 'deduplicated', 'dropped'];
export const TOLD_ERROR = ['ambiguous', 'supervisor-failed', 'menu-blocked', 'tmux-failed'];
export const PROBES = ['deduplicated', 'injected', 'unanswered'];
export const RULES = [
  'duplicate-in-attempt',
  'duplicate-on-retry',
  'duplicate-across-callers',
  'crossed-after-ambiguous',
  'false-success',
  'reservation-leak',
  'no-progress',
];

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isAttempt = (value) => typeof value === 'string' && /^[AB][1-9]$/.test(value);
const isIncarnation = (value) => Number.isInteger(value) && value > 0;
const isOwners = (value) => Array.isArray(value) && value.every(isAttempt);
const isSubmit = (event) => event.type === 'supervisor-submit' || event.type === 'fallback-submit';

const SUBMIT = { incarnation: isIncarnation, copies: isOwners, menu: (value) => typeof value === 'boolean' };
/** The five separate facts of a row, each with the action (`seq`) and the attempt it belongs to. */
const EVENTS = {
  'supervisor-submit': SUBMIT,
  'fallback-attempt': {},
  'fallback-submit': SUBMIT,
  reply: { reply: (value) => REPLIES.includes(value) },
  result: {
    told: (value) => TOLD_OK.includes(value) || TOLD_ERROR.includes(value),
    path: (value) => value === 'supervisor' || value === 'tmux' || value === null,
  },
};
const POST = {
  composer: isOwners,
  accepted: (value) => isRecord(value) && Object.entries(value).every(([key, owners]) => isIncarnation(Number(key)) && isOwners(owners) && owners.length > 0),
  socket: (value) => typeof value === 'boolean',
  menu: (value) => typeof value === 'boolean',
  incarnation: isIncarnation,
};

function fieldErrors(value, fields, where) {
  const errors = Object.keys(value).filter((key) => !Object.hasOwn(fields, key)).map((key) => `${where}.${key} is an unknown field`);
  for (const [key, valid] of Object.entries(fields)) if (!valid(value[key])) errors.push(`${where}.${key} is not valid`);
  return errors;
}

function actionErrors(action, index) {
  const where = `actions[${index}]`;
  if (!isRecord(action)) return [`${where} must be an object`];
  const errors = Object.keys(action).filter((key) => !['seq', 'actor', 'op', 'outcome'].includes(key)).map((key) => `${where}.${key} is an unknown field`);
  if (action.seq !== index + 1) errors.push(`${where}.seq must be ${index + 1}`);
  if (!Object.hasOwn(ACTORS, action.actor)) return [...errors, `${where} has the unknown actor "${action.actor}"`];
  if (!Object.hasOwn(ACTORS[action.actor], action.op)) return [...errors, `${where} has the unknown operation "${action.op}" for ${action.actor}`];
  const outcomes = ACTORS[action.actor][action.op];
  if (outcomes === null ? action.outcome !== undefined : !outcomes.includes(action.outcome)) errors.push(`${where} has the unknown outcome "${action.outcome}" for ${action.op}`);
  return errors;
}

function eventErrors(event, index, steps) {
  const where = `expect.events[${index}]`;
  if (!isRecord(event)) return [`${where} must be an object`];
  if (!Object.hasOwn(EVENTS, event.type)) return [`${where} has the unknown event "${event.type}"`];
  const { type, ...rest } = event;
  return fieldErrors(rest, { seq: (value) => Number.isInteger(value) && value >= 1 && value <= steps, attempt: isAttempt, ...EVENTS[type] }, where);
}

function callErrors(trace) {
  if (!isRecord(trace.call)) return ['call must be an object'];
  const { method, dedupKey, messageId } = trace.call;
  const errors = Object.keys(trace.call).filter((key) => !['method', 'dedupKey', 'messageId'].includes(key)).map((key) => `call.${key} is an unknown field`);
  if (!METHODS.includes(method)) errors.push(`call.method "${method}" is unknown`);
  if (typeof dedupKey !== 'string' || dedupKey === '') errors.push('call.dedupKey is missing');
  if (messageId !== null && (typeof messageId !== 'string' || messageId === '')) errors.push('call.messageId must be null or a text');
  if ((messageId !== null) !== (trace.label === API_CONTRACT)) errors.push(`a trace has the label ${API_CONTRACT} exactly when its calls share a messageId`);
  return errors;
}

/** Every problem in one trace; an empty list means valid. The order of `actions` is never repaired. */
export function traceErrors(trace) {
  if (!isRecord(trace)) return ['trace must be an object'];
  const errors = [];
  if (trace.schema !== TRACE_SCHEMA) errors.push(`schema must be ${TRACE_SCHEMA}`);
  if (typeof trace.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(trace.id)) errors.push('id must be a lowercase slug');
  if (typeof trace.title !== 'string' || trace.title === '') errors.push('title is missing');
  if (!['baseline', 'model', 'control', 'sample'].includes(trace.origin)) errors.push(`origin "${trace.origin}" is unknown`);
  if (typeof trace.note !== 'string') errors.push('note must be a text');
  errors.push(...callErrors(trace));
  if (!Array.isArray(trace.actions) || trace.actions.length === 0) errors.push('actions must be a non-empty list');
  else errors.push(...trace.actions.flatMap(actionErrors));
  if (!isRecord(trace.expect)) return [...errors, 'expect is missing'];
  const { events, post, probe, rules } = trace.expect;
  if (!Array.isArray(events)) errors.push('expect.events must be a list');
  else errors.push(...events.flatMap((event, index) => eventErrors(event, index, trace.actions?.length ?? 0)));
  if (!isRecord(post) || Object.keys(post).length === 0) errors.push('expect.post is empty');
  else errors.push(...fieldErrors(post, POST, 'expect.post'));
  if (!PROBES.includes(probe)) errors.push(`expect has the unknown probe "${probe}"`);
  if (!Array.isArray(rules)) errors.push('expect.rules must be a list');
  else for (const rule of rules) if (!RULES.includes(rule)) errors.push(`expect has the unknown rule "${rule}"`);
  if (errors.length > 0) return errors;
  if (JSON.stringify(acceptedOwners(events)) !== JSON.stringify(post.accepted)) errors.push('expect.post.accepted is not what the submit events add up to');
  const broken = brokenRules({ actions: trace.actions, events, post, probe });
  if (JSON.stringify(broken) !== JSON.stringify(rules)) errors.push(`expect.rules must be [${broken.join(', ')}], as its events show`);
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

/** `'A token'`, `'A token fail'` or `'env menu-open'` become numbered actions. */
export function parseActions(lines) {
  return lines.map((line, index) => {
    const [actor, op, outcome] = line.split(' ');
    return actor === 'env' ? { seq: index + 1, actor, op } : { seq: index + 1, actor, op, outcome: outcome ?? 'ok' };
  });
}

/** The owners of the copies that each pane incarnation accepted, in order. */
function acceptedOwners(events) {
  const accepted = {};
  for (const event of events) if (isSubmit(event) && event.copies.length > 0) (accepted[event.incarnation] ??= []).push(...event.copies);
  return accepted;
}

/** The attempt each caller action belongs to, and the action that started each attempt. */
function attemptsOf(actions) {
  const count = { A: 0, B: 0 };
  const started = new Map();
  const owner = new Map();
  for (const { seq, actor, op } of actions) {
    if (!Object.hasOwn(count, actor)) continue;
    if (op === 'start') started.set(`${actor}${count[actor] += 1}`, seq);
    owner.set(seq, `${actor}${count[actor]}`);
  }
  return { started, owner };
}

/** The action after which no fault is active any more; Infinity while one still is. */
function lastFault({ actions, events, post }) {
  if (!post.socket || post.menu) return Infinity;
  const faults = actions.filter(({ actor, op, outcome }) => actor === 'env' || op === 'timeout' || outcome !== 'ok').map(({ seq }) => seq);
  // An Enter that lands in the menu closes it.
  const closed = events.filter((event) => isSubmit(event) && event.menu).map(({ seq }) => seq);
  return Math.max(0, ...faults, ...closed);
}

/** The rules that one row breaks, in the order of RULES. A row has `actions`, `events`, `post` and `probe`. */
export function brokenRules(row) {
  const broken = new Set();
  const accepted = {};
  const { started, owner } = attemptsOf(row.actions);
  const ambiguous = new Map(row.actions
    .filter(({ op, outcome }) => op === 'timeout' || (op === 'reply' && outcome === 'lost'))
    .map(({ seq }) => [owner.get(seq), seq]));
  const quiet = lastFault(row);
  for (const event of row.events) {
    if (isSubmit(event)) {
      const pane = accepted[event.incarnation] ??= [];
      for (const copy of event.copies) {
        if (pane.includes(copy)) broken.add('duplicate-in-attempt');
        else if (pane.some((earlier) => earlier[0] === copy[0])) broken.add('duplicate-on-retry');
        else if (pane.length > 0) broken.add('duplicate-across-callers');
        pane.push(copy);
      }
    } else if (event.type === 'fallback-attempt') {
      if (ambiguous.get(event.attempt) <= event.seq) broken.add('crossed-after-ambiguous');
    } else if (event.type === 'result') {
      if (!TOLD_OK.includes(event.told)) {
        if (started.get(event.attempt) > quiet) broken.add('no-progress');
      } else if (!Object.values(accepted).some((pane) => pane.length > 0)) broken.add('false-success');
    }
  }
  if (row.probe === 'unanswered') broken.add('reservation-leak');
  return RULES.filter((rule) => broken.has(rule));
}

/** The situations that PRD WI-1 lists. Each one needs its own scenario. */
export const SITUATIONS = Object.freeze([
  'first-delivery-then-replay',
  'two-callers-coalesced',
  'waiter-after-failed-owner',
  'refused-connection',
  'missing-socket',
  'strict-supervisor-refusal',
  'missing-echo-with-purge',
  'submit-confirmation-502',
  'timeout-before-arrival',
  'reset-then-dedup',
  'reset-then-missing-socket',
  'reset-then-unreadable-token',
  'late-success',
  'menu-takes-first-enter',
  'dashboard-restart',
  'new-supervisor',
  'fallback-then-socket-back',
  'reused-message-id',
]);

/** Problems of the scenario list as a whole: every situation once, nothing else, each trace valid. */
export function scenarioErrors(scenarios) {
  const ids = scenarios.map((scenario) => scenario.id);
  return [
    ...scenarios.flatMap((scenario) => traceErrors(scenario).map((error) => `${scenario.id}: ${error}`)),
    ...SITUATIONS.filter((id) => !ids.includes(id)).map((id) => `the situation ${id} has no scenario`),
    ...ids.filter((id, index) => ids.indexOf(id) !== index).map((id) => `${id}: duplicate id`),
    ...ids.filter((id) => !SITUATIONS.includes(id)).map((id) => `${id} is no listed situation`),
  ];
}

/** Problems of the coverage inventory, checked against the scenarios it names. */
export function inventoryErrors(inventory, scenarios) {
  const errors = [];
  const ids = new Set(scenarios.map((scenario) => scenario.id));
  const names = new Set();
  for (const entry of inventory.tests) {
    if (typeof entry.name !== 'string' || typeof entry.path !== 'string' || !Number.isInteger(entry.line)) errors.push(`the test at line ${entry.line} needs a name, a path and a line`);
    if (names.has(entry.name)) errors.push(`duplicate test name "${entry.name}"`);
    names.add(entry.name);
    for (const list of ['real', 'doubles']) if (!Array.isArray(entry[list]) || entry[list].length === 0) errors.push(`"${entry.name}" does not say what is ${list === 'real' ? 'real' : 'a double'}`);
    if (entry.scenario === null) {
      if (!entry.reason) errors.push(`"${entry.name}" has no scenario and no reason`);
    } else if (!ids.has(entry.scenario)) errors.push(`"${entry.name}" names the unknown scenario ${entry.scenario}`);
  }
  const operations = Object.entries(ACTORS).filter(([actor]) => actor !== 'B' && actor !== 'env')
    .flatMap(([actor, ops]) => Object.keys(ops).map((op) => `${actor === 'A' ? 'caller' : 'supervisor'} ${op}`));
  const mapped = inventory.holdPoints.map((point) => point.op);
  if (JSON.stringify(mapped) !== JSON.stringify(operations)) errors.push(`the hold points must be ${operations.join(', ')}`);
  return errors;
}
