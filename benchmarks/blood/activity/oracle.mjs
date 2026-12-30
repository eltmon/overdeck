/**
 * PAN-7963: what a contender must answer. The shipped reader
 * (`src/lib/cloister/transcript-activity.ts`) is the truth, also where its
 * answer is surprising; `SURPRISES` lists those places. Each edge case is a
 * small synthetic transcript, written with explicit bytes where they matter.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readTranscriptActivity } from '../../../src/lib/cloister/transcript-activity.ts';
import { createRandom, MIN, notification, SEC, T0, writeFixture } from './fixtures.mjs';
import { orderedActivity } from './metrics.mjs';

export const askOracle = (query) => readTranscriptActivity(query);

const FIELDS = ['firstAt', 'lastAt', 'model', 'tool', 'gateCommand', 'queuedGate', 'folders'];
const isTime = (value) => Number.isSafeInteger(value);
const isIntervals = (value) => Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(isTime));
const SHAPES = {
  firstAt: (value) => value === null || isTime(value),
  lastAt: (value) => value === null || isTime(value),
  model: isIntervals, tool: isIntervals, gateCommand: isIntervals,
  queuedGate: (value) => typeof value === 'boolean',
  folders: (value) => Array.isArray(value) && value.length <= 20 && value.every((folder) => typeof folder === 'string'),
};

/** The first difference in words, or null. Order counts, and null is not the same as an empty activity. */
export function findDifference(expected, actual) {
  if (expected === null || actual === null) {
    return expected === actual ? null : `expected ${expected === null ? 'null' : 'an activity'}, got ${actual === null ? 'null' : 'an activity'}`;
  }
  if (typeof actual !== 'object') return `expected an activity, got ${typeof actual}`;
  const extra = Object.keys(actual).find((field) => !FIELDS.includes(field));
  if (extra) return `unknown field ${extra}`;
  for (const field of FIELDS) {
    if (!SHAPES[field](actual[field])) return `${field} has the wrong shape`;
    if (JSON.stringify(expected[field]) === JSON.stringify(actual[field])) continue;
    if (!Array.isArray(expected[field])) return `${field}: expected ${expected[field]}, got ${actual[field]}`;
    if (expected[field].length !== actual[field].length) return `${field}: expected ${expected[field].length} entries, got ${actual[field].length}`;
    const index = expected[field].findIndex((entry, at) => JSON.stringify(entry) !== JSON.stringify(actual[field][at]));
    return `${field}[${index}]: expected ${JSON.stringify(expected[field][index])}, got ${JSON.stringify(actual[field][index])}`;
  }
  return null;
}

// ---------------------------------------------------------------- records ---

const iso = (ms) => new Date(T0 + ms).toISOString();
const base = (ms, extra) => ({ timestamp: iso(ms), gitBranch: 'feature/x', cwd: '/work/x', ...extra });
const prompt = (ms, content = 'go', extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...base(ms, extra) });
const said = (ms, extra = {}, model = 'claude-opus-5-6') => ({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'ok' }] }, ...base(ms, extra) });
const call = (ms, id, name, input = {}, extra = {}) => ({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id, name, input }] }, ...base(ms, extra) });
const bash = (ms, id, command, extra) => call(ms, id, 'Bash', { command }, extra);
const result = (ms, id, extra = {}) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'out' }] }, ...base(ms, extra) });
const queued = (ms, content, operation = 'enqueue') => ({ type: 'queue-operation', operation, timestamp: iso(ms), content });
const codex = (ms, type, payload) => ({ timestamp: iso(ms), type, payload });
const item = (ms, payload) => codex(ms, 'response_item', payload);

const SESSION = '11111111-2222-4333-8444-555555555555';
const encode = (line) => (Buffer.isBuffer(line) ? line : Buffer.from(typeof line === 'string' ? line : JSON.stringify(line)));
const joined = (lines, separator = '\n') => Buffer.concat(lines.flatMap((line, index) => (index === 0 ? [encode(line)] : [Buffer.from(separator), encode(line)])));

/** `expect` is worked out by hand from the reader's rules, in seconds after T0; other cases are only compared. */
const at = (...pairs) => pairs.map(([from, to]) => [T0 + from * SEC, T0 + to * SEC]);
const cases = [];
const add = (name, files, { query = {}, expect } = {}) => {
  cases.push({ name, files: Array.isArray(files) ? { main: joined(files) } : files, query, expect });
};
const addCodex = (name, lines, options = {}) => add(name, lines, { ...options, query: { kind: 'codex', ...options.query } });

add('story', [prompt(0), call(10 * SEC, 'a', 'Read'), result(12 * SEC, 'a'), '{"type":"assistant","torn', bash(20 * SEC, 'b', 'npx vitest run'), result(80 * SEC, 'b'), said(90 * SEC)], {
  expect: { firstAt: T0, lastAt: T0 + 90 * SEC, model: at([0, 10], [12, 20], [80, 90]), tool: at([10, 12]), gateCommand: at([20, 80]), queuedGate: true, folders: ['/work/x'] },
});
add('empty file', { main: Buffer.alloc(0) }, { expect: { firstAt: null, lastAt: null, model: [], tool: [], gateCommand: [], queuedGate: false, folders: [] } });
add('only noise', [{ type: 'progress', timestamp: iso(0) }, '', '   ', 'null', '[]', '42']);

// Time.
add('gap of exactly ten minutes', [prompt(0), said(10 * MIN)], { expect: { model: at([0, 600]) } });
add('gap one millisecond over', [prompt(0), said(10 * MIN + 1)], { expect: { model: [] } });
add('window bounds are inclusive', [prompt(999), prompt(1_000), said(2_000), said(3_000), said(3_001)], { query: { sinceMs: T0 + 1_000, untilMs: T0 + 3_000 }, expect: { firstAt: T0 + 1_000, lastAt: T0 + 3_000, model: at([1, 2], [2, 3]) } });
add('records out of order', [prompt(30 * SEC), said(20 * SEC), said(25 * SEC), result(26 * SEC, 'none'), said(10 * SEC)], { expect: { firstAt: T0 + 10 * SEC, lastAt: T0 + 30 * SEC, model: at([20, 25]) } });
add('timestamps', [
  prompt(0), said(1, { timestamp: '2026-12-20T10:00:05Z' }), said(2, { timestamp: '2026-12-20T12:00:06.5+02:00' }), said(3, { timestamp: '2026-12-20T10:00:07.123456789Z' }),
  said(4, { timestamp: '2026-12-20T07:30:08.25-02:30' }), said(5, { timestamp: 'soon' }), said(6, { timestamp: '' }), said(7, { timestamp: 1_797_760_809_000 }), said(8, { timestamp: null }),
  said(9, { timestamp: '2026-13-20T10:00:09Z' }), said(10, { timestamp: '2026-02-30T10:00:09Z' }), said(11, { timestamp: '2026-12-20T10:60:09Z' }), said(12, { timestamp: '2026-12-20T10:00:60Z' }),
  said(13, { timestamp: '2026-12-20T24:00:00Z' }), said(14, { timestamp: '2026-12-20T24:00:01Z' }), said(15, { timestamp: '2026-12-21' }), said(16, { timestamp: '2026-12-20T10:10Z' }),
  said(17, { timestamp: '+002026-12-20T10:11:00.000Z' }), said(18, { timestamp: '-000000-12-20T10:11:00.000Z' }),
]);

// Branch.
add('wrong branch', [prompt(0), bash(SEC, 'a', 'npx tsc'), result(9 * SEC, 'a'), said(10 * SEC)], { query: { branch: 'main' }, expect: { firstAt: null, lastAt: null, model: [], gateCommand: [], queuedGate: false, folders: [] } });
add('branch changes in the middle', [
  prompt(0), said(5 * SEC), prompt(20 * SEC, 'go', { gitBranch: 'main', cwd: '/m' }), bash(21 * SEC, 'a', 'npx vitest', { gitBranch: 'main' }), result(30 * SEC, 'a'),
  bash(31 * SEC, 'b', 'npx vitest'), result(40 * SEC, 'b', { gitBranch: 'main' }), said(41 * SEC, { gitBranch: '' }), said(42 * SEC, { gitBranch: undefined }), said(43 * SEC),
], { query: { branch: 'feature/x' }, expect: { firstAt: T0, lastAt: T0 + 43 * SEC, model: at([0, 5], [30, 31], [42, 43]), tool: [], gateCommand: at([31, 40]), queuedGate: true, folders: ['/work/x'] } });

// Gates, waits and notifications.
const background = (...end) => [prompt(0), bash(10 * SEC, 'gate', 'npm run typecheck'), result(11 * SEC, 'gate'), said(30 * SEC), ...end];
add('gate ended by the queue', background(queued(300 * SEC, notification('gate')), queued(400 * SEC, notification('gate'))), { expect: { gateCommand: at([10, 11], [10, 300]), lastAt: T0 + 30 * SEC } });
add('gate ended by a user record', background(prompt(300 * SEC, notification('gate')), said(310 * SEC)), { expect: { gateCommand: at([10, 11], [10, 300]), model: at([0, 10], [11, 30], [300, 310]) } });
add('notification that was not enqueued', background(queued(300 * SEC, notification('gate'), 'dequeue'), queued(301 * SEC, 7)), { expect: { gateCommand: at([10, 11]) } });
add('notification in blocks, with spaces and twice', background(
  prompt(300 * SEC, [{ type: 'text', text: `${notification(' \n gate\u00a0')} ${notification('other')}` }, 'skip', null, { type: 'text', text: '<tool-use-id></tool-use-id><tool-use-id>ga' }, { type: 'text', text: 'te</tool-use-id>' }, { type: 'image' }]),
), { expect: { gateCommand: at([10, 11], [10, 300]) } });
add('notification before the gate ends', [prompt(0), bash(SEC, 'g', 'npx tsc'), queued(5 * SEC, notification('g')), result(9 * SEC, 'g')], { expect: { gateCommand: at([1, 5], [1, 9]) } });
add('gate on another branch', [prompt(0), bash(SEC, 'g', 'npx tsc', { gitBranch: 'main' }), result(2 * SEC, 'g'), queued(5 * SEC, notification('g'))], { query: { branch: 'feature/x' }, expect: { gateCommand: [], queuedGate: false } });
add('waits', [['Bash', { command: 'sleep 30' }], ['Bash', { command: 'pan ci wait x' }], ['AskUserQuestion'], ['Agent'], ['mcp__overdeck__wait_ci'], ['wait'], ['pan_wait'], ['ask_operator'], ['waiter'], ['Tasks'], ['await_it'], ['Monitor', { command: 'npm test' }]]
  .flatMap(([name, input], index) => [prompt(index * MIN), call(index * MIN + SEC, `w${index}`, name, input), result(index * MIN + 9 * SEC, `w${index}`)]), {
  expect: { tool: at([481, 489], [541, 549], [601, 609]), gateCommand: at([661, 669]), queuedGate: true },
});
add('interrupted and synthetic', [prompt(0), call(SEC, 'a', 'Edit'), prompt(60 * SEC), result(61 * SEC, 'a'), said(62 * SEC), call(63 * SEC, 'b', 'Edit'), said(64 * SEC, {}, '<synthetic>'), result(65 * SEC, 'b'), said(66 * SEC)], { expect: { model: at([0, 1], [61, 62], [62, 63], [65, 66]), tool: [] } });
add('parallel calls and repeated ids', [prompt(0), call(SEC, 'a', 'Read'), call(2 * SEC, 'b', 'Read'), said(3 * SEC), result(4 * SEC, 'b'), result(5 * SEC, 'a'), result(6 * SEC, 'a'), call(7 * SEC, 'c', 'Read'), bash(8 * SEC, 'c', 'npx tsc'), result(9 * SEC, 'c')], { expect: { model: at([0, 1], [6, 7]), tool: at([2, 4], [1, 5]), gateCommand: at([8, 9]) } });
add('one record with several calls and results', [
  prompt(0), { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Read' }, 'x', { type: 'tool_use', name: 'Read' }, { type: 'tool_use', id: 'g', name: 'Bash', input: { command: 'npm test' } }] }, ...base(SEC) },
  { type: 'user', message: { content: [{ type: 'text', text: 'ignored' }, { type: 'tool_result', tool_use_id: 'g' }, { type: 'tool_result' }, { type: 'tool_result', tool_use_id: 'a' }] }, ...base(5 * SEC) },
], { expect: { model: at([0, 1]), tool: at([1, 5], [1, 5]), gateCommand: at([1, 5]) } });

// Folders.
add('twenty-one folders', Array.from({ length: 23 }, (_, index) => prompt(index * SEC, 'go', { cwd: `/work/${index % 22}` })), { expect: { folders: Array.from({ length: 20 }, (_, index) => `/work/${index}`) } });
add('folder text', ['/größe/日本/🙂', '/tab\t"quote"\\', '/work/\u2027x', '', 7, null, '/\u0000nul', '/\ufeffbom'].map((cwd, index) => prompt(index * SEC, 'go', { cwd })));
add('escaped folder text', ['/\\u00e9\\ud83d\\ude42\\/x', '/lone\\ud800', '/lone\\udc00x', '/\\ud800\\ud83d\\ude42', '/é🙂/x', '/\\b\\f\\n\\r\\t'].map((cwd, index) => JSON.stringify(prompt(index * SEC, 'go', { cwd: '@' })).replace('@', cwd)));

// Lines and bytes.
const story = [prompt(0), said(2 * SEC), prompt(3 * SEC), said(5 * SEC)];
const two = { expect: { model: at([0, 2], [3, 5]) } };
add('final newline', { main: Buffer.concat([joined(story), Buffer.from('\n')]) }, two);
add('CRLF lines and empty lines', { main: joined(story, '\r\n\r\n\n') }, two);
add('lone CR ends a line', { main: joined(story, '\r') }, two);
add('unterminated last line', { main: joined(story).subarray(0, -1) }, { expect: { model: at([0, 2]), lastAt: T0 + 3 * SEC } });
add('byte order mark', { main: Buffer.concat([Buffer.from('\ufeff'), joined(story)]) }, { expect: { firstAt: T0 + 2 * SEC, model: at([3, 5]) } });
add('Unicode line separators do not end a line', [prompt(0), said(SEC), prompt(2 * SEC, 'a\u2028b'), said(3 * SEC), prompt(4 * SEC, 'a\u2029b'), said(5 * SEC), prompt(6 * SEC, 'a\u0085b'), said(7 * SEC)], { expect: { model: at([0, 1], [2, 3], [4, 5], [6, 7]) } });
add('invalid UTF-8', [prompt(0), ...[[0xff], [0xe2, 0x82], [0xf0, 0x9f, 0x99], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x80]].map((bytes, index) => {
  const [head, tail] = JSON.stringify(prompt((index + 1) * SEC, 'go', { cwd: '/x@y' })).split('@');
  return Buffer.concat([Buffer.from(head), Buffer.from(bytes), Buffer.from(tail)]);
})]);
for (const shift of [0, 1, 2, 3]) {
  // The emoji lies across the 64 KiB border of the read stream.
  const head = JSON.stringify(prompt(0, '@', { cwd: '/a' })).split('@')[0].length;
  add(`character across a chunk border, shift ${shift}`, [prompt(0, `${'x'.repeat(65_536 - head - shift)}🙂`, { cwd: '/a' }), said(SEC, { cwd: '/🙂' })], { expect: { model: at([0, 1]), folders: ['/a', '/🙂'] } });
}
add('newline at a chunk border', [prompt(0, 'x'.repeat(65_536 - JSON.stringify(prompt(0, '')).length)), said(SEC), '\r', said(2 * SEC)], { expect: { model: at([0, 1], [1, 2]) } });
add('line of three MiB', [prompt(0), said(SEC, { data: 'é\\"'.repeat(500_000) }), said(2 * SEC)], { expect: { model: at([0, 1], [1, 2]) } });

// JSON.
const raw = (ms, middle, type = '"type":"user"') => `{${type},"message":{"content":"go"},"timestamp":"${iso(ms)}","cwd":"/j${ms}"${middle}}`;
add('valid JSON of many kinds', [raw(0, ''), raw(1, ',"n":[-0,1.5e+10,1E400,0.1,true,false,null,{},[]]'), raw(2, ' , "a" : [ 1 , 2 ] \t'), raw(3, ',"type":"assistant"'), raw(4, ',"cwd":"/last","cwd":"/very-last"'), raw(5, `,"deep":${'['.repeat(100)}${']'.repeat(100)}`), raw(6, `,"deep":${'[{"a":'.repeat(2_000)}1${'}]'.repeat(2_000)}`), raw(7, ',"\\u0063wd":"/escaped-key"'), raw(8, ',"s":"\\u0041\\/\\b"')]);
add('broken JSON', [raw(0, ''), ...[',', ',"a":01', ',"a":.5', ',"a":1.', ',"a":+1', ',"a":1e', ',"a":\'x\'', ',"a":"\t"', ',"a":"\u0001"', ',"a":"\\x41"', ',"a":"\\u12g4"', ',"a":[1,]', ',"a":{"b":1,}', ',"a":nul', ',"a":NaN', ',a:1', ',"a" 1', ',"a":[1 2]', '}', ',"a":-', ',"a":[', '} x'].map((middle, index) => raw(index + 1, middle)), `${raw(50, '')} `, `\u00a0${raw(51, '')}`]);
add('markers', [prompt(0), '{"type": "assistant","timestamp":"2026-12-20T10:00:01.000Z"}', '{"type": "assistant","timestamp":"2026-12-20T10:00:02.000Z","x":{"type":"user"}}', '{"\\u0074ype":"assistant","timestamp":"2026-12-20T10:00:03.000Z","x":{"type":"user"}}', '{"x":{"type":"user"},"timestamp":"2026-12-20T10:00:04.000Z"}'], { expect: { model: at([0, 2], [2, 3]) } });
add('fields of the wrong type', [
  prompt(0), { type: 'user', ...base(SEC) }, { type: 'user', message: 'x', ...base(2 * SEC) }, { type: 'assistant', message: { content: 'text' }, ...base(3 * SEC) }, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 5, name: {}, input: [] }] }, ...base(4 * SEC) },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 5 }] }, ...base(5 * SEC) }, { type: 'user', message: { content: { a: 1 } }, ...base(6 * SEC) }, { type: 'assistant', message: [{ model: '<synthetic>' }], ...base(7 * SEC) }, { type: 'user', message: { content: [] }, ...base(8 * SEC) },
], { expect: { model: at([2, 3], [3, 4], [6, 7]), tool: at([4, 5]) } });

// Codex.
addCodex('codex story', [
  codex(0, 'session_meta', { git: { branch: 'feature/x' } }), codex(0, 'turn_context', { cwd: '/work/x' }), codex(0, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage' } }), item(10 * SEC, { type: 'reasoning' }),
  item(10 * SEC, { type: 'custom_tool_call', call_id: 'a', name: 'exec', input: 'tools.read("a.ts")' }), codex(11 * SEC, 'event_msg', { type: 'token_count' }), item(12 * SEC, { type: 'custom_tool_call_output', call_id: 'a' }),
  item(20 * SEC, { type: 'function_call', call_id: 'b', name: 'shell', arguments: '{"cmd":"npx vitest run"}' }), item(80 * SEC, { type: 'function_call_output', call_id: 'b' }), item(90 * SEC, { type: 'message', role: 'assistant' }),
], { query: { branch: 'feature/x' }, expect: { firstAt: T0, lastAt: T0 + 90 * SEC, model: at([0, 10], [12, 20], [80, 90]), tool: at([10, 12]), gateCommand: at([20, 80]), queuedGate: true, folders: ['/work/x'] } });
addCodex('codex arguments', [
  { arguments: '{"cmd":"npx tsc"}' }, { arguments: '{"command":"npx tsc"}' }, { arguments: '{"cmd":"","command":"npx tsc"}' }, { arguments: '{"cmd":["npx","tsc"],"command":"ls"}' }, { arguments: '["cd x && tsc"]' }, { arguments: 'npx tsc' }, { arguments: 'sleep 5' },
  { arguments: '{"a":1}', input: 'npx tsc' }, { input: 'tools.exec_command({cmd:"npx vitest"})' }, { arguments: '{"cmd":"x\\nnpx\\u0020tsc"}' }, { arguments: '"npx tsc"' }, { arguments: '' }, {}, { arguments: { cmd: 'npx tsc' } }, { arguments: ' {"cmd":"sleep 9"} ' }, { arguments: '{"cmd":"npx tsc","cmd":"ls"}' }, { arguments: '{"cmd":"sleep 9"' },
].flatMap((payload, index) => [item(index * MIN, { type: 'function_call', call_id: `c${index}`, name: 'shell', ...payload }), item(index * MIN + SEC, { type: 'function_call_output', call_id: `c${index}` })]));
addCodex('codex state and other records', [
  item(0, { type: 'reasoning' }), codex(SEC, 'turn_context', { cwd: '/a' }), item(2 * SEC, { type: 'reasoning' }), codex(3 * SEC, 'session_meta', { git: { branch: 'feature/x' } }), item(4 * SEC, { type: 'reasoning' }), codex(5 * SEC, 'turn_context', { cwd: '' }), codex(5 * SEC, 'turn_context', { cwd: '/b' }),
  item(6 * SEC, { type: 'message', role: 'user' }), item(7 * SEC, { type: 'message', role: 'assistant' }), codex(8 * SEC, 'event_msg', { type: 'item_completed', item: { type: 'AgentMessage' } }), codex(9 * SEC, 'event_msg', { type: 'task_started' }), codex(10 * SEC, 'event_msg', { type: 'user_message' }),
  item(11 * SEC, { type: 'web_search_call' }), { timestamp: iso(12 * SEC), type: 'response_item' }, { timestamp: iso(13 * SEC), type: 'response_item', payload: [{ type: 'reasoning' }] }, codex(14 * SEC, 'session_meta', {}), item(15 * SEC, { type: 'reasoning' }),
], { query: { branch: 'feature/x' }, expect: { firstAt: T0 + 4 * SEC, lastAt: T0 + 10 * SEC, model: at([2, 4], [4, 7]), folders: ['/a', '/b'] } });

// Files.
const child = (path, lines) => ({ [`${SESSION}/subagents/${path}`]: joined(lines) });
add('subagents and workflow subagents', {
  main: joined([prompt(10 * SEC), call(12 * SEC, 'open', 'Read'), said(40 * SEC)]),
  ...child('agent-b.jsonl', [result(20 * SEC, 'open'), said(25 * SEC, { cwd: '/b' }), prompt(30 * SEC, 'go', { gitBranch: 'main' }), said(31 * SEC, { gitBranch: 'main' })]),
  ...child('agent-a.jsonl', [prompt(21 * SEC), said(55 * SEC, { cwd: '/a' })]),
  ...child('workflows/run-2/agent-z.jsonl', [prompt(SEC, 'go', { cwd: '/z' }), said(2 * SEC)]),
  ...child('workflows/run-1/agent-é.jsonl', [prompt(3 * SEC, 'go', { cwd: '/y' }), said(4 * SEC)]),
  ...child('workflows/agent-no.jsonl', [prompt(0), said(SEC)]), ...child('other.jsonl', [prompt(0), said(SEC)]), ...child('agent-x.txt', [prompt(0), said(SEC)]),
}, { query: { branch: 'feature/x' }, expect: { firstAt: T0 + SEC, lastAt: T0 + 55 * SEC, model: at([10, 12], [21, 55], [20, 25], [3, 4], [1, 2]), tool: [], folders: ['/work/x', '/a', '/b', '/y', '/z'] } });
add('folder limit across files', { main: joined(Array.from({ length: 15 }, (_, index) => prompt(index, 'go', { cwd: `/m${index}` }))), ...child('agent-a.jsonl', Array.from({ length: 15 }, (_, index) => prompt(index, 'go', { cwd: `/m${index + 10}` }))) }, { expect: { folders: Array.from({ length: 20 }, (_, index) => `/m${index}`) } });
add('name that is no session', { 'notes.jsonl': joined(story), ...child('agent-a.jsonl', [prompt(0), said(SEC)]) }, { ...two, query: { file: 'notes.jsonl' } });
add('missing file', { 'other.jsonl': joined(story) }, { expect: null });
add('missing file with subagents', child('agent-a.jsonl', story), { expect: null });
add('folder instead of a file', { [`${SESSION}.jsonl/x`]: joined(story) }, { expect: null });
add('unknown kind', story, { query: { kind: 'kimi' }, expect: null });

export const EDGE_CASES = cases;

/** Where the shipped reader's answer may surprise. The pilot copies these; it does not correct them. */
export const SURPRISES = [
  'A carriage return alone ends a line, although JSON allows one between two values (case "lone CR ends a line").',
  'A byte order mark makes the first record invalid JSON, so it is lost (case "byte order mark").',
  'The marker filter compares text: a record written with a space after "type": is skipped unless a nested object holds a marker (case "markers").',
  'A final record without a newline is read, but a torn one is dropped without a sign (case "unterminated last line").',
  'A command list that starts with a gate counts as a gate also when the tool itself is a waiting tool (case "waits", Monitor with npm test).',
  'A gate that a notification ends before its own result gives two intervals (case "notification before the gate ends").',
];

/** Timestamps that only V8's old date parser accepts. Neither harness writes them; the native reader takes ISO 8601 only. */
export const OUT_OF_CONTRACT_TIMESTAMPS = ['Sun, 20 Dec 2026 10:00:05 GMT', '2026-12-20 10:00:05Z', 'Dec 20 2026 10:00:05 UTC'];

/** Commands from random parts of the reader's patterns: each is one call whose kind shows in the result. */
export function commandCase(seed, count = 1_500) {
  const random = createRandom(seed, 'commands');
  const parts = ['npx', 'bunx', '--yes', '--', '-p x', 'vitest', 'playwright', 'test', 'tsc', 'eslint', 'npm', 'pnpm', 'yarn', 'bun', 'run', 'lint', 'typecheck', 'build', 'build:x', 'tests', 'scripts/', 'gate-admitted.mjs', 'tsc-admitted.mjs', 'gate-admittedxmjs',
    'sleep', '5', 'do', 'pan', 'pr', 'ci', 'worker', 'lane', 'wait', 'waits', 'gh', 'event', 'listen', '/.bin/', './node_modules/.bin/', ';', '&&', '|', '(', '\n', '_', 'é', 'x', '-', '"', ':'];
  const gaps = [' ', ' ', ' ', '', '  ', '\t', '\n', '\u00a0', '\u2003', '\u3000', '\ufeff', '\u0085', '\r', '\v'];
  const command = () => Array.from({ length: random.int(1, 6) }, () => random.pick(parts) + random.pick(gaps)).join('');
  return {
    name: `random commands ${seed}`,
    files: { main: joined(Array.from({ length: count }, (_, index) => [bash(index * 10, `c${index}`, command()), result(index * 10 + 5, `c${index}`)]).flat()) },
    query: {},
  };
}

/** Small random sessions: a few ids, branches and records in any order, with broken lines between them. */
export function randomCase(seed, index, kind) {
  const random = createRandom(seed, `random:${kind}:${index}`);
  const id = () => random.pick(['a', 'b', 'c', '']);
  const command = () => random.pick(['ls', 'npx vitest', 'npm run build', 'sleep 3', 'pan lane wait x', 'eslint .', 'npm test; sleep 5']);
  let now = 0;
  const lines = Array.from({ length: random.int(5, 60) }, () => {
    now += random.pick([0, 1, 500, 5 * SEC, MIN, 10 * MIN, 10 * MIN + 1, -SEC]);
    const extra = { gitBranch: random.pick(['feature/x', 'feature/x', 'main', undefined]), cwd: `/w${random.int(0, 24)}` };
    const make = kind === 'claude'
      ? [() => prompt(now, 'go', extra), () => prompt(now, notification(id()), extra), () => said(now, extra), () => said(now, extra, '<synthetic>'), () => bash(now, id(), command(), extra), () => call(now, id(), random.pick(['Read', 'Agent', 'x_wait']), {}, extra), () => result(now, id(), extra), () => queued(now, notification(id()))]
      : [() => codex(now, 'session_meta', { git: { branch: extra.gitBranch } }), () => codex(now, 'turn_context', { cwd: extra.cwd }), () => codex(now, 'event_msg', { type: random.pick(['task_started', 'token_count']) }), () => item(now, { type: 'reasoning' }), () => item(now, { type: 'function_call', call_id: id(), name: 'shell', arguments: JSON.stringify({ cmd: command() }) }), () => item(now, { type: 'custom_tool_call', call_id: id(), name: 'exec', input: command() }), () => item(now, { type: random.pick(['function_call_output', 'custom_tool_call_output']), call_id: id() })];
    const line = JSON.stringify(random.pick(make)());
    return random.chance(0.04) ? line.slice(0, random.int(0, line.length)) : line;
  });
  return {
    name: `random ${kind} ${seed}/${index}`,
    files: { main: joined(lines, random.pick(['\n', '\r\n'])) },
    query: { kind, branch: random.pick([null, 'feature/x']), sinceMs: T0 + random.pick([0, 30 * SEC]), untilMs: T0 + random.pick([10 * MIN, 24 * 60 * MIN]) },
  };
}

/** Writes a case below `root` and gives its query. */
export function writeCase(root, folder, { files, query: { file = `${SESSION}.jsonl`, ...query } }) {
  mkdirSync(dirname(join(root, folder, file)), { recursive: true });
  for (const [path, content] of Object.entries(files)) writeFixture(root, join(folder, path === 'main' ? file : path), content);
  return { kind: 'claude', branch: null, sinceMs: T0, untilMs: T0 + 24 * 60 * MIN, ...query, path: join(root, folder, file) };
}

/** Every case a contender must pass for one seed. */
export const casesFor = (seed) => [
  ...EDGE_CASES, commandCase(seed), ...['claude', 'codex'].flatMap((kind) => Array.from({ length: 60 }, (_, index) => randomCase(seed, index, kind))),
];

/** Runs the cases against the oracle and an arm; returns one line per difference, with the ordered answers for the smallest repro. */
export async function findCaseDifferences(root, cases, run) {
  const differences = [];
  for (const [index, testCase] of cases.entries()) {
    const query = writeCase(root, `case-${index}`, testCase);
    const expected = await askOracle(query);
    let actual;
    try { actual = await run(query); } catch (error) { actual = undefined; differences.push({ name: testCase.name, difference: `threw ${error.message}` }); continue; }
    const difference = findDifference(expected, actual);
    if (difference) differences.push({ name: testCase.name, difference, expected: orderedActivity(expected), bytes: testCase.files.main?.length ?? 0 });
  }
  return differences;
}
