/**
 * Deterministic synthetic Claude transcripts for the search pilot (PAN-7964).
 *
 * Nothing here reads a real transcript. The byte shares in MIX are an assumption,
 * fixed before any contender was timed; docs/research/blood-search.md repeats them.
 */
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdtempSync, openSync, realpathSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const PRIMARY_SEED = 7963;
export const HELD_OUT_SEED = 2901;
export const KIB = 1024;
export const MIB = 1024 * KIB;

/** Target share of file bytes per record kind. */
export const MIX = Object.freeze({
  longEscaped: 0.30,
  shortLines: 0.10,
  nonAscii: 0.10,
  toolRecords: 0.28,
  metadataBlobs: 0.20,
  repeatedFields: 0.02,
});

/** mulberry32: a small seeded generator, so a fixture depends on its seed only. */
export function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYLLABLES = ['ba', 'ke', 'lo', 'mi', 'nu', 'ra', 'se', 'ti', 'vo', 'zu', 'cha', 'dre', 'fli', 'gron', 'pla', 'sta'];
const FOREIGN = ['検索', '会話', 'naïve', 'café', 'über', 'e\u0301tude', 'привет', '🚀', '👩‍💻', 'données', '한국어', '𝒳𝒴'];

function buildVocabulary(random) {
  return Array.from({ length: 4000 }, () => {
    const count = 1 + Math.floor(random() * 4);
    return Array.from({ length: count }, () => SYLLABLES[Math.floor(random() * SYLLABLES.length)]).join('');
  });
}

const between = (random, min, max) => min + Math.floor(random() * (max - min + 1));
const pick = (random, list) => list[Math.floor(random() * list.length)];

function words(random, vocabulary, chars) {
  const parts = [];
  for (let size = 0; size < chars;) {
    // Squaring skews toward the front of the list, so terms repeat as in prose.
    const word = vocabulary[Math.floor(random() ** 2 * vocabulary.length)];
    parts.push(word);
    size += word.length + 1;
  }
  return parts.join(' ');
}

/** Prose and code with newlines, quotes, tabs and backslashes, so JSON escapes are dense. */
function escapedText(random, vocabulary, chars) {
  const parts = [];
  for (let size = 0; size < chars;) {
    const line = random() < 0.4
      ? `\tconst ${pick(random, vocabulary)} = "${words(random, vocabulary, 24)}\\n";\n`
      : `${words(random, vocabulary, between(random, 40, 160))}.\n`;
    parts.push(line);
    size += line.length;
  }
  return parts.join('');
}

const stamp = (index) => new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();

function envelope(random, index, type) {
  const hex = () => Math.floor(random() * 0x100000000).toString(16).padStart(8, '0');
  return {
    parentUuid: `${hex()}-0000-4000-8000-${hex()}0000`,
    isSidechain: false,
    type,
    uuid: `${hex()}-0000-4000-8000-${hex()}0000`,
    timestamp: stamp(index),
    cwd: '/synthetic/project',
    version: '0.0.0-synthetic',
  };
}

function messageRecord(random, index, role, text) {
  // A third of prompts use the plain-string content form.
  const content = role === 'user' && random() < 0.34 ? text : [{ type: 'text', text }];
  return { ...envelope(random, index, role), message: { role, content } };
}

const builders = {
  longEscaped: (random, vocabulary, index) => [
    messageRecord(random, index, 'assistant', escapedText(random, vocabulary, between(random, 4 * KIB, 40 * KIB))),
  ],
  shortLines: (random, vocabulary, index) => Array.from({ length: 16 }, (_, offset) => (
    random() < 0.1
      ? { ...envelope(random, index + offset, 'attachment'), attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: words(random, vocabulary, 60) } }
      : messageRecord(random, index + offset, random() < 0.5 ? 'user' : 'assistant', words(random, vocabulary, between(random, 10, 120)))
  )),
  nonAscii: (random, vocabulary, index) => {
    const parts = Array.from({ length: between(random, 100, 900) }, () => (random() < 0.5 ? pick(random, FOREIGN) : pick(random, vocabulary)));
    return [messageRecord(random, index, random() < 0.5 ? 'user' : 'assistant', parts.join(' '))];
  },
  toolRecords: (random, vocabulary, index) => {
    const id = `toolu_${index}`;
    const output = escapedText(random, vocabulary, between(random, 2 * KIB, 16 * KIB));
    return [
      { ...envelope(random, index, 'assistant'), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: words(random, vocabulary, 80) } }] } },
      { ...envelope(random, index + 1, 'user'), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output }] }, toolUseResult: { stdout: output, stderr: '', interrupted: false } },
    ];
  },
  metadataBlobs: (random, vocabulary, index) => [
    { type: 'api-request-blob', timestamp: stamp(index), request: { messages: [{ role: 'user', content: escapedText(random, vocabulary, between(random, 16 * KIB, 64 * KIB)) }] } },
  ],
  repeatedFields: (random, vocabulary, index) => {
    // Duplicate text in one message, plus a sibling field that repeats it.
    const text = words(random, vocabulary, 200);
    return [{
      ...envelope(random, index, 'assistant'),
      summary: text,
      message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'text', text }, { type: 'thinking', thinking: text }] },
    }];
  },
};

/** One alphanumeric word, so the FTS tokenizer keeps the sentinel as a single term. */
export const sentinelFor = (seed, tag) => `zq${seed}sentinel${tag}x`;

/**
 * Build JSONL of about `bytes` bytes whose last record carries `sentinel`.
 * Each step adds the kind furthest below its target share, so the mix holds at
 * every size and a truncated prefix has the same composition.
 */
export function buildTranscript({ seed, bytes, sentinel, startIndex = 0, mix = MIX }) {
  const random = createRandom(seed);
  const vocabulary = buildVocabulary(random);
  const kinds = Object.keys(mix);
  const written = Object.fromEntries(kinds.map((kind) => [kind, 0]));
  const lines = [];
  let total = 0;
  let index = startIndex;
  while (total < bytes) {
    const kind = kinds.reduce((best, next) => (written[next] / mix[next] < written[best] / mix[best] ? next : best));
    for (const record of builders[kind](random, vocabulary, index)) {
      const line = `${JSON.stringify(record)}\n`;
      lines.push(line);
      const size = Buffer.byteLength(line);
      written[kind] += size;
      total += size;
      index += 1;
    }
  }
  lines.push(`${JSON.stringify(messageRecord(random, index, 'assistant', `final record ${sentinel}`))}\n`);
  return { buffer: Buffer.from(lines.join('')), records: lines.length, bytesByKind: written, nextIndex: index + 1 };
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** Throw unless `path` lies strictly inside `root`. */
export function assertInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`path is outside the scratch directory: ${path}`);
  }
}

/** Throw when any existing component of `path` below `root` is a symlink. */
export function assertNoSymlink(root, path) {
  assertInside(root, path);
  let current = resolve(root);
  for (const part of relative(current, resolve(path)).split(sep)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`symlink in scratch path: ${current}`);
  }
}

export const managedScratchRoot = () => join(homedir(), '.overdeck', 'tmp');

/** Create a fresh private directory below `parent`, which must be a real directory in the managed root. */
export function createScratch(parent, managedRoot = managedScratchRoot()) {
  const root = realpathSync(managedRoot);
  if (resolve(parent) !== resolve(managedRoot)) assertNoSymlink(managedRoot, parent);
  const real = realpathSync(parent);
  if (real !== root) assertInside(root, real);
  return mkdtempSync(join(real, 'blood-search-'));
}

/** Write a new file and refuse to follow or replace an existing path. */
export function writeFixture(scratch, path, buffer) {
  assertNoSymlink(scratch, path);
  const fd = openSync(path, 'wx', 0o600);
  try {
    for (let offset = 0; offset < buffer.length;) offset += writeSync(fd, buffer, offset);
  } finally {
    closeSync(fd);
  }
}
