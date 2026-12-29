/**
 * PAN-7963: synthetic transcripts for the offline Blood pilot.
 *
 * Every byte comes from a seed, never from a live session. The same seed and
 * cell give the same files on every machine, so their SHA-256 values are the
 * identity of the corpus. Files are written only into a fresh private folder
 * below the managed scratch root.
 *
 * Run as a program (`fixtures.mjs <folder> <seed>`) it writes the corpus in a
 * process of its own and prints the manifest: the independent second pass of
 * the baseline.
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEED = 7963;
export const HELD_OUT_SEED = 2901;
export const T0 = Date.parse('2026-12-20T10:00:00.000Z');
export const SEC = 1_000;
export const MIN = 60 * SEC;
const KiB = 1024;
const MiB = 1024 * KiB;

/** `bytes` is the size of the whole cell; subagents take their share from it. */
export const CELLS = [
  { id: 'claude-256k', kind: 'claude', bytes: 256 * KiB, subagents: [] },
  { id: 'claude-8m', kind: 'claude', bytes: 8 * MiB, subagents: [] },
  { id: 'codex-256k', kind: 'codex', bytes: 256 * KiB, subagents: [] },
  { id: 'codex-8m', kind: 'codex', bytes: 8 * MiB, subagents: [] },
  { id: 'claude-32m-mixed', kind: 'claude', bytes: 32 * MiB, subagents: [3 * MiB, 3 * MiB, 3 * MiB, 3 * MiB], primary: true },
];
export const PRIMARY_CELL = CELLS.find((cell) => cell.primary).id;

/** Small seeded generator (mulberry32); `key` separates streams of one seed. */
export function createRandom(seed, key = '') {
  let state = createHash('sha256').update(`${seed}:${key}`).digest().readUInt32LE(0);
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  return { next, int, chance: (share) => next() < share, pick: (list) => list[int(0, list.length - 1)] };
}

// ---------------------------------------------------------------- scratch ---

/** The account's home, not `HOME`: the processes of the pilot run with an isolated one. */
export const managedScratchRoot = () => join(userInfo().homedir, '.overdeck', 'tmp');

/** Throws unless `path` is strictly inside `root` and no part of it below `root` is a symlink. */
export function assertInside(root, path) {
  const target = resolve(path);
  const inner = relative(resolve(root), target);
  if (!isAbsolute(path) || inner === '' || inner === '..' || inner.startsWith(`..${sep}`) || isAbsolute(inner)) {
    throw new Error('refused: the path is outside the managed scratch folder');
  }
  let current = resolve(root);
  for (const part of inner.split(sep)) {
    current = join(current, part);
    let info;
    try { info = lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error('refused: the path goes through a symlink');
  }
  return target;
}

/** A fresh folder of mode 0700 below the managed root, marked so that the hourly backup skips it. */
export function createScratch(parent = managedScratchRoot()) {
  const root = managedScratchRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (resolve(parent) !== root) assertInside(root, parent);
  const dir = mkdtempSync(join(realpathSync(parent), 'blood-activity-'));
  writeFileSync(join(dir, '.nobackup'), '');
  for (const name of ['home', 'tmp']) mkdirSync(join(dir, name), { mode: 0o700 });
  return dir;
}

// ---------------------------------------------------------------- content ---

const WORDS = [
  'const', 'return', 'await', 'interval', 'export function', 'import', '=>', '{', '}', '();', '"quoted"', "'single'", '\\n',
  'transcript', 'delivery', 'merge', 'null', '===', '// note', '\t', '\n', '\n  ', 'größe', '→', '✓', '日本語', '🙂', 'a/b/c.ts',
  '{"type":"user"}', '"type":"assistant"', '<div class="row">', '0x1f', '1024', 'error TS2322:', 'PASS', 'expected 3 to equal 4',
];

/** One text per stream; payloads are slices of it, so 32 MiB costs little to make. */
function createText(random) {
  const parts = [];
  let length = 0;
  while (length < 192 * KiB) {
    const word = random.pick(WORDS);
    parts.push(word, ' ');
    length += word.length + 1;
  }
  const pool = parts.join('');
  return (size) => {
    const wanted = Math.min(size, pool.length - 1);
    const start = random.int(0, pool.length - wanted - 1);
    // A slice must not cut a surrogate pair: JSON would then escape the half.
    return pool.slice(start, start + wanted).toWellFormed().replaceAll('\ufffd', '?');
  };
}

/** Mostly short, sometimes tens of KiB, never more than a sixteenth of the file. */
function payloadSize(random, fileBytes) {
  const draw = random.next();
  const size = draw < 0.6 ? random.int(200, 2_000) : draw < 0.9 ? random.int(2_000, 12_000) : random.int(12_000, 60_000);
  return Math.min(size, Math.floor(fileBytes / 16));
}

const PLAIN_COMMANDS = ['git status --short', 'cat build.log', 'grep vitest package.json', 'ls -la src/lib', 'npm run dev', "sed -n '1,80p' a.ts"];
const GATE_COMMANDS = ['npx vitest run src/a.test.ts', 'npm run typecheck', 'cd x && npx playwright test', 'npm run lint:changed', 'npm run build', 'node scripts/gate-admitted.mjs chain:x -- npm run y', './node_modules/.bin/eslint src'];
const WAIT_COMMANDS = ['sleep 30', 'until test -f x; do sleep 5; done', 'pan ci wait feature/pan-1', 'gh event listen'];
const PLAIN_TOOLS = ['Read', 'Edit', 'Grep', 'Write', 'mcp__overdeck__browser_snapshot'];
const WAIT_TOOLS = ['AskUserQuestion', 'Agent', 'Task', 'mcp__overdeck__wait_ci', 'mcp__overdeck__ask_operator'];
const FOLDERS = ['/work/x', '/work/x/src', '/work/x/src/lib', '/work/x/docs', '/work/x/tests'];
export const BRANCH = 'feature/pan-1';

export const notification = (id) =>
  `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n</task-notification>`;

const hex = (random, length) => Array.from({ length }, () => random.int(0, 15).toString(16)).join('');
const uuid = (random) => `${hex(random, 8)}-${hex(random, 4)}-4${hex(random, 3)}-8${hex(random, 3)}-${hex(random, 12)}`;

/** Weighted steps of a session, the same mix for both harnesses. */
const STEPS = [
  ['prompt', 4], ['say', 14], ['think', 12], ['tool', 34], ['parallel', 3], ['gate', 5], ['backgroundGate', 4],
  ['wait', 5], ['interrupted', 2], ['synthetic', 1], ['gap', 1], ['folder', 1], ['otherBranch', 1], ['noise', 24],
].flatMap(([name, weight]) => Array(weight).fill(name));

/** Drives one session: the clock, open background gates and the choice of steps. `write` holds the harness's record shapes. */
function tellStory(random, bytes, startMs, write, lines) {
  let now = startMs;
  let nextCall = 0;
  const pending = [];
  const pass = (min, max) => { now += random.int(min, max); return now; };
  const callId = () => `call_${(nextCall += 1).toString().padStart(6, '0')}`;
  const size = () => payloadSize(random, bytes);
  const run = (name, command, min, max) => {
    const id = callId();
    write.call(pass(SEC, 40 * SEC), id, name, command);
    write.result(pass(min, max), id, size());
    return id;
  };
  write.start(now);
  write.prompt(now);
  // The last record fills the file to its exact size, so stop before a large step could pass it.
  while (lines.bytes < bytes - Math.min(bytes / 4, 300 * KiB)) {
    while (pending.length > 0 && pending[0].at <= now) write.notify(pass(10, 500), pending.shift().id, random.chance(0.5));
    switch (random.pick(STEPS)) {
      case 'prompt': write.prompt(pass(5 * SEC, 5 * MIN)); break;
      case 'say': write.say(pass(SEC, 60 * SEC), size()); break;
      case 'think': write.think(pass(SEC, 90 * SEC), size()); break;
      case 'tool':
        if (random.chance(0.5)) run('Bash', random.pick(PLAIN_COMMANDS), 20, 20 * SEC);
        else run(random.pick(PLAIN_TOOLS), '', 5, 4 * SEC);
        break;
      case 'parallel': {
        const ids = [callId(), callId(), callId()];
        for (const id of ids) write.call(pass(1, SEC), id, random.pick(PLAIN_TOOLS), '');
        for (const id of ids.reverse()) write.result(pass(1, 3 * SEC), id, size());
        break;
      }
      case 'gate': run('Bash', random.pick(GATE_COMMANDS), 3 * SEC, 6 * MIN); break;
      case 'backgroundGate':
        pending.push({ id: run('Bash', random.pick(GATE_COMMANDS), 50, SEC), at: now + random.int(30 * SEC, 8 * MIN) });
        pending.sort((a, b) => a.at - b.at);
        break;
      case 'wait':
        if (random.chance(0.5)) run('Bash', random.pick(WAIT_COMMANDS), 5 * SEC, 8 * MIN);
        else run(random.pick(WAIT_TOOLS), '', 5 * SEC, 8 * MIN);
        break;
      case 'interrupted':
        write.call(pass(SEC, 20 * SEC), callId(), 'Edit', '');
        write.prompt(pass(5 * SEC, MIN));
        break;
      case 'synthetic': write.synthetic(pass(SEC, 10 * SEC)); break;
      case 'gap': write.say(pass(10 * MIN + 1, 50 * MIN), 200); break;
      case 'folder': write.folder(pass(1, 100), random.pick(FOLDERS)); break;
      case 'otherBranch': write.toggleBranch(); break;
      default: write.noise(pass(1, 500), size() * 2);
    }
  }
  write.fill(now, bytes);
  return now;
}

function createLines() {
  const lines = {
    list: [],
    bytes: 0,
    add(record) {
      const line = Buffer.from(`${JSON.stringify(record)}\n`);
      lines.list.push(line);
      lines.bytes += line.length;
    },
    /** One record no reader needs, padded so that the file has exactly `bytes`. */
    fill(record, bytes) {
      const empty = Buffer.byteLength(JSON.stringify({ ...record, padding: '' })) + 1;
      const missing = bytes - lines.bytes - empty;
      if (missing < 0) throw new Error(`fixture is ${-missing} bytes too large`);
      lines.add({ ...record, padding: 'x'.repeat(missing) });
    },
  };
  return lines;
}

const at = (ms) => new Date(ms).toISOString();

function claudeFile(random, { bytes, startMs, sessionId, sidechain }) {
  const lines = createLines();
  const text = createText(random);
  let folder = FOLDERS[0];
  let branch = BRANCH;
  const base = () => ({
    parentUuid: uuid(random), isSidechain: sidechain, userType: 'external', cwd: folder, sessionId, version: '2.1.0', gitBranch: branch,
  });
  const tail = (ms) => ({ uuid: uuid(random), timestamp: at(ms) });
  const assistant = (ms, content, model = 'claude-opus-5-6') => lines.add({
    ...base(),
    type: 'assistant',
    message: { model, id: `msg_${hex(random, 20)}`, type: 'message', role: 'assistant', content, usage: { input_tokens: 3, cache_read_input_tokens: random.int(1_000, 200_000), output_tokens: random.int(1, 4_000) } },
    ...tail(ms),
  });
  const user = (ms, content, extra = {}) => lines.add({ ...base(), type: 'user', message: { role: 'user', content }, ...tail(ms), ...extra });
  const endMs = tellStory(random, bytes, startMs, {
    start: (ms) => lines.add({ type: 'last-prompt', timestamp: at(ms), lastPrompt: 'go', sessionId }),
    prompt: (ms) => user(ms, text(300)),
    say: (ms, size) => assistant(ms, [{ type: 'text', text: text(size) }]),
    think: (ms, size) => assistant(ms, [{ type: 'thinking', thinking: text(size), signature: hex(random, 200) }]),
    call: (ms, id, name, command) => assistant(ms, [{
      type: 'tool_use', id, name, input: name === 'Bash' ? { command, description: text(40) } : { file_path: '/work/x/a.ts', new_string: text(400) },
    }]),
    // Claude Code keeps the output twice: for the model and for its own view.
    result: (ms, id, size) => {
      const content = text(size);
      user(ms, [{ type: 'tool_result', tool_use_id: id, content }], { toolUseResult: { stdout: content.slice(0, 4_000), stderr: '', interrupted: false } });
    },
    notify: (ms, id, queued) => (queued
      ? lines.add({ type: 'queue-operation', operation: 'enqueue', timestamp: at(ms), sessionId, content: notification(id) })
      : user(ms, notification(id))),
    synthetic: (ms) => assistant(ms, [{ type: 'text', text: 'Usage limit reached' }], '<synthetic>'),
    folder: (_ms, next) => { folder = next; },
    toggleBranch: () => { branch = branch === BRANCH ? 'main' : BRANCH; },
    noise: (ms, size) => lines.add(random.chance(0.5)
      ? { ...base(), type: 'progress', data: { type: 'hook_progress', output: text(size) }, ...tail(ms) }
      : { type: 'file-history-snapshot', messageId: uuid(random), snapshot: { timestamp: at(ms), backups: { 'a.ts': text(size) } } }),
    fill: (ms, total) => lines.fill({ type: 'progress', timestamp: at(ms) }, total),
  }, lines);
  return { lines, endMs };
}

function codexFile(random, { bytes, startMs, sessionId }) {
  const lines = createLines();
  const text = createText(random);
  let folder = FOLDERS[0];
  const add = (ms, type, payload) => lines.add({ timestamp: at(ms), type, payload });
  const item = (ms, payload) => add(ms, 'response_item', payload);
  const turn = (ms) => add(ms, 'turn_context', { cwd: folder, approval_policy: 'never', model: 'gpt-5.5' });
  const started = new Set();
  const input = (ms) => {
    add(ms, 'event_msg', random.pick([{ type: 'task_started' }, { type: 'user_message', message: text(200) }, { type: 'item_completed', item: { type: 'UserMessage', text: text(200) } }]));
  };
  const endMs = tellStory(random, bytes, startMs, {
    start: (ms) => { add(ms, 'session_meta', { id: sessionId, cwd: folder, git: { branch: BRANCH, commit_hash: hex(random, 40) } }); turn(ms); },
    prompt: input,
    say: (ms, size) => item(ms, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text(size) }] }),
    think: (ms, size) => item(ms, { type: 'reasoning', summary: [], encrypted_content: hex(random, 64).repeat(Math.ceil(size / 64)) }),
    call: (ms, id, name, command) => {
      if (random.chance(0.5)) {
        item(ms, { type: 'function_call', name: name === 'Bash' ? 'shell' : name, arguments: JSON.stringify(command ? { [random.pick(['cmd', 'command'])]: command, workdir: folder } : { path: 'a.ts' }), call_id: id });
        started.add(id);
      } else {
        item(ms, { type: 'custom_tool_call', status: 'completed', call_id: id, name: name === 'Bash' ? 'exec' : name, input: command ? `tools.exec_command({cmd:${JSON.stringify(command)}})` : text(300) });
      }
    },
    result: (ms, id, size) => {
      item(ms, { type: started.delete(id) ? 'function_call_output' : 'custom_tool_call_output', call_id: id, output: text(size) });
      add(ms, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: random.int(1_000, 200_000) } } });
    },
    // Codex reports a background command by a later result of the same call, which the reader does not count.
    notify: (ms, id) => item(ms, { type: 'custom_tool_call_output', call_id: id, output: 'exited' }),
    synthetic: (ms) => item(ms, { type: 'message', role: 'developer', content: [{ type: 'input_text', text: text(200) }] }),
    folder: (ms, next) => { folder = next; turn(ms); },
    toggleBranch: () => {},
    noise: (ms, size) => add(ms, random.pick(['compacted', 'world_state', 'event_msg']), { type: 'agent_message', message: text(size) }),
    fill: (ms, total) => lines.fill({ timestamp: at(ms), type: 'compacted' }, total),
  }, lines);
  return { lines, endMs };
}

/** The files of one cell in the order the reader opens them, and the query of the simulated analytics request. */
export function generateCell(cell, seed) {
  const random = createRandom(seed, cell.id);
  const sessionId = uuid(random);
  const mainBytes = cell.bytes - cell.subagents.reduce((sum, bytes) => sum + bytes, 0);
  if (cell.kind === 'codex') {
    const { lines, endMs } = codexFile(random, { bytes: mainBytes, startMs: T0, sessionId });
    return finishCell(cell, endMs, [{ path: `.codex/sessions/2026/12/20/rollout-2026-12-20T10-00-00-${sessionId}.jsonl`, lines }]);
  }
  const project = '.claude/projects/-work-x';
  const main = claudeFile(random, { bytes: mainBytes, startMs: T0, sessionId, sidechain: false });
  const files = [{ path: `${project}/${sessionId}.jsonl`, lines: main.lines }];
  cell.subagents.forEach((bytes, index) => {
    const child = claudeFile(createRandom(seed, `${cell.id}/${index}`), { bytes, startMs: T0 + (index + 1) * 7 * MIN, sessionId, sidechain: true });
    // The last one belongs to a workflow run, which the reader finds one level deeper.
    const folder = index === cell.subagents.length - 1 ? 'subagents/workflows/run-1' : 'subagents';
    files.push({ path: `${project}/${sessionId}/${folder}/agent-a${index}.jsonl`, lines: child.lines });
  });
  return finishCell(cell, main.endMs, files);
}

/** The window leaves out the first and the last five minutes, so both bounds do work. */
const finishCell = (cell, endMs, files) => ({
  cell,
  query: { kind: cell.kind, branch: BRANCH, sinceMs: T0 + 5 * MIN, untilMs: endMs - 5 * MIN },
  files: files.map(({ path, lines }) => ({ path, content: Buffer.concat(lines.list), records: lines.list.length })),
});

/** Writes a file below `root` once; an existing file or a symlink on the way is an error. */
export function writeFixture(root, path, content) {
  const target = assertInside(root, join(root, path));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
  return target;
}

/** Writes one cell and describes it without any machine path; `query` alone holds the real path. */
export function materializeCell(root, cell, seed) {
  const { files, query } = generateCell(cell, seed);
  const folder = `${cell.id}-${seed}`;
  const paths = files.map((file) => writeFixture(root, join(folder, file.path), file.content));
  return {
    id: cell.id,
    seed,
    kind: cell.kind,
    bytes: files.reduce((sum, file) => sum + file.content.length, 0),
    records: files.reduce((sum, file) => sum + file.records, 0),
    files: files.map(({ path, content, records }) => ({
      path, bytes: content.length, records, sha256: createHash('sha256').update(content).digest('hex'),
    })),
    query: { ...query, path: paths[0] },
  };
}

/** What may be stored of a materialized cell. */
export const describeCell = ({ query: { path: _path, ...query }, ...cell }) => ({ ...cell, query });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, seed] = process.argv.slice(2);
  assertInside(managedScratchRoot(), root);
  process.stdout.write(JSON.stringify(CELLS.map((cell) => materializeCell(root, cell, Number(seed)))));
}
