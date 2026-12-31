/**
 * A stand-in for Claude Code on Windows (PAN-531).
 *
 * `bun build --compile --outfile claude.exe` turns it into one program without a
 * shell. As far as Overdeck looks it behaves like Claude Code: `--version`
 * answers, `--session-id <id>` creates the transcript
 * `<home>/.claude/projects/<folder>/<id>.jsonl`, `--resume <id>` continues it,
 * the prompt is `❯ `, and each line it reads gets the answer `fake-reply:<text>`
 * on the screen and in the transcript. Any other subcommand exits 0. The Unix
 * twin for tests is tests/helpers/anywhere/fake-claude.ts.
 *
 * `STAND_IN_LOG=<file>` makes it append its pid and arguments to that file.
 * The transcript lines carry no `model`, so no cost is attributed to it.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const VERSION = '2.1.358 (Claude Code)';
const PROMPT = '❯ ';
/** Bracketed-paste marks and every other CSI sequence a terminal sends. */
const CSI = /\x1b\[[0-9;?]*[A-Za-z~]/g;

const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};

if (args.some((arg) => ['--version', '-v', 'version'].includes(arg))) {
  console.log(VERSION);
  process.exit(0);
}
if (args[0] !== undefined && !args[0].startsWith('-')) process.exit(0);

const cwd = process.cwd();
const created = valueOf('--session-id');
const sessionId = created ?? valueOf('--resume');

function record(prompt: string, reply: string): void {
  if (!sessionId) return;
  const line = (type: 'user' | 'assistant', content: unknown): string => `${JSON.stringify({
    type, uuid: randomUUID(), sessionId, cwd, timestamp: new Date().toISOString(), message: { role: type, content },
  })}\n`;
  const folder = join(homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'));
  mkdirSync(folder, { recursive: true });
  appendFileSync(join(folder, `${sessionId}.jsonl`), line('user', prompt) + line('assistant', [{ type: 'text', text: reply }]));
}

if (process.env.STAND_IN_LOG) appendFileSync(process.env.STAND_IN_LOG, `${JSON.stringify({ pid: process.pid, args })}\n`);
if (created) record('stand-in session start', 'stand-in ready');

let pending = '';
const { stdin, stdout } = process;
const composer = stdin.isTTY === true;
let drawn = false;

/** Print `above`, then the input line: between two rules on a terminal, as Overdeck's submit code reads it. */
function draw(above = ''): void {
  if (!composer) {
    stdout.write(`${above}${PROMPT}`);
    return;
  }
  const rule = '─'.repeat(60);
  const column = PROMPT.length + pending.length;
  stdout.write(`${drawn ? '\x1b[1A' : ''}\r\x1b[J${above}${rule}\r\n${PROMPT}${pending}\r\n${rule}\x1b[1A\r\x1b[${column}C`);
  drawn = true;
}

if (composer) stdin.setRawMode(true);
stdin.setEncoding('utf8');
stdin.on('data', (chunk: string) => {
  if (composer && chunk === '\x03') process.exit(0);
  pending = (pending + chunk).replace(CSI, '');
  const lines = pending.split(/\r\n|\r|\n/);
  pending = lines.pop() ?? '';
  const answered = lines.filter((line) => line !== '').map((line) => {
    const reply = `fake-reply:${line}`;
    record(line, reply);
    return `${composer ? `${PROMPT}${line}\r\n` : ''}${reply}\r\n`;
  });
  if (composer || answered.length > 0) draw(answered.join(''));
});
stdin.on('end', () => process.exit(0));
draw();
