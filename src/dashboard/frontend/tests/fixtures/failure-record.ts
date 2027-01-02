/**
 * What the server knew, for a first-hour spec that failed (PAN-8540). CI uploads the folder. No import of Playwright
 * here: a Vitest test loads this file too.
 *
 * It writes only `server.log`, `turns.json`, `hooks.log` and `*.jsonl` files, because the homes hold tokens and
 * sign-ins. Nothing here throws: a spec that failed must fail with its own error.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { claudeProjectsRoot } from '../../../../lib/runtimes/storage/claude-code.js';
import { codexSessionsRoot } from '../../../../lib/runtimes/storage/codex.js';

const LOG_LINES = 400;
const FILE_BYTES = 200 * 1024;
const REQUEST_MS = 5_000;

export interface FailureRecordSources {
  /** The address of a dashboard that still runs. Without it nothing is asked. */
  baseUrl?: string;
  /** Its OVERDECK_HOME. */
  home: string;
  /** The HOME of the programs that wrote transcripts. */
  personHome?: string;
  /** What the server printed until now. */
  output?: () => string;
}

const attempt = (step: () => void): void => {
  try {
    step();
  } catch {
    // What is not there, or cannot be read, is left out.
  }
};

/** A file name without folders. CI uploads no hidden file, so no name begins with a dot. */
const flatName = (path: string): string => path.replace(/[^\w.-]/g, '_').slice(-200).replace(/^\.+/, '');

/** Every `*.jsonl` file below `root`, without links. */
function transcriptsBelow(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.jsonl'))
    .map((path) => join(root, path))
    .filter((path) => lstatSync(path).isFile());
}

async function answerOf(url: string, headers: Record<string, string>): Promise<{ status?: number; body?: unknown; error?: string }> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new Error(`no answer in ${REQUEST_MS} ms`)), REQUEST_MS);
  try {
    const response = await fetch(url, { headers, signal: limit.signal });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: text };
    }
  } catch (error) {
    return { error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** For each conversation, what the page asks about its turn and what the server's last activity event says. */
async function turnsOf(baseUrl: string, home: string): Promise<unknown> {
  const headers: Record<string, string> = { origin: baseUrl };
  attempt(() => { headers['x-overdeck-internal-token'] = readFileSync(join(home, 'internal-token'), 'utf8').trim(); });
  const list = await answerOf(`${baseUrl}/api/conversations`, headers);
  if (!Array.isArray(list.body)) return list;
  return Promise.all((list.body as { name: string; tmuxSession: string }[]).map(async ({ name, tmuxSession }) => {
    const [result, runtime] = await Promise.all([
      answerOf(`${baseUrl}/api/conversations/${encodeURIComponent(name)}/result`, headers),
      answerOf(`${baseUrl}/api/agents/${encodeURIComponent(tmuxSession)}/runtime`, headers),
    ]);
    return { name, tmuxSession, result, runtime };
  }));
}

export async function writeFailureRecord(folder: string, { baseUrl, home, personHome, output }: FailureRecordSources): Promise<void> {
  attempt(() => { mkdirSync(folder, { recursive: true }); });
  if (output) attempt(() => writeFileSync(join(folder, 'server.log'), output().split('\n').slice(-LOG_LINES).join('\n')));

  const keep = (file: string, name: string): void => attempt(() => writeFileSync(join(folder, name), readFileSync(file).subarray(-FILE_BYTES)));
  // Each root with the home that its file names start from.
  const roots: (readonly [string, string])[] = [[home, join(home, 'agents')]];
  if (personHome) roots.push([personHome, claudeProjectsRoot(personHome)], [personHome, codexSessionsRoot(join(personHome, '.codex'))]);
  for (const [base, root] of roots) {
    attempt(() => { for (const file of transcriptsBelow(root)) keep(file, flatName(relative(base, file))); });
  }
  keep(join(home, 'logs/hooks.log'), 'hooks.log');

  if (baseUrl) {
    const turns = await turnsOf(baseUrl, home);
    attempt(() => writeFileSync(join(folder, 'turns.json'), JSON.stringify(turns, null, 2)));
  }
}
