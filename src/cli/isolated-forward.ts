/**
 * PAN-5754 D-7 (FR-7): in an isolated agent, forward verbs that need the operator's rights or a
 * terminal socket to `POST /api/self/cli`, which runs them as self jobs for this agent.
 *
 * Outside an isolated context this returns null at once. A help request (`--help` or `-h` before
 * any `--`) also returns null at once, so Commander prints the help locally (PAN-6197). Inside one
 * it posts the argv; a 404 `verb-not-forwarded` returns null so the verb runs locally with the
 * agent token, and so does an unreachable dashboard, a 401/503, or a dashboard without the route.
 * Otherwise it follows the job's `next` waits until the job ends, writes its stdout and stderr, and
 * returns its exit code. A job the dashboard lost (404 `unknown-job`, e.g. after a restart) exits 75.
 *
 * `worker report`, `lane report` and `acceptance answer` read their text from stdin on the dashboard side, so a
 * `--file <path>` here is read locally (with this agent's own sandboxed rights) and sent as stdin.
 */
import { readFile } from 'node:fs/promises';

import { dashboardFetch, isIsolatedAgentContext } from '../lib/dashboard-client/agent-credential.js';
import { isQuestionForm } from './commands/ask-question.js';

export const FORWARDED_JOB_LOST_EXIT = 75;

const STDIN_VERBS: ReadonlyArray<readonly string[]> = [['worker', 'report'], ['lane', 'report'], ['acceptance', 'answer']];

/** True when argv asks for help (`--help` or `-h` before any `--`): Commander prints help locally. */
export function isHelpRequest(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

export interface IsolatedForwardDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: (path: string, init?: RequestInit) => Promise<Response>;
  readFile?: (path: string) => Promise<string>;
  readStdin?: () => Promise<string>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface JobAnswer {
  status?: string;
  jobId?: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  error?: string | null;
  code?: string;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/** `{ argv, stdin? }`: a report's `--file`/`--stdin` turned into the body's stdin. */
async function requestBody(argv: readonly string[], deps: Required<Pick<IsolatedForwardDeps, 'readFile' | 'readStdin'>>): Promise<{ argv: string[]; stdin?: string }> {
  if (!STDIN_VERBS.some((prefix) => prefix.every((word, index) => argv[index] === word))) return { argv: [...argv] };
  const rest: string[] = [];
  let stdin: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === '--stdin') {
      stdin = await deps.readStdin();
    } else if (token === '--file' || token.startsWith('--file=')) {
      const path = token === '--file' ? argv[++index] : token.slice('--file='.length);
      if (path) stdin = await deps.readFile(path);
    } else {
      rest.push(token);
    }
  }
  return stdin === undefined ? { argv: rest } : { argv: rest, stdin };
}

export async function maybeForwardIsolatedVerb(argv: readonly string[] = process.argv.slice(2), deps: IsolatedForwardDeps = {}): Promise<number | null> {
  const env = deps.env ?? process.env;
  // Help needs no operator rights, and the dashboard's argv policy refuses `--help` (PAN-6197).
  if (!isIsolatedAgentContext(env) || argv.length === 0 || argv[0]!.startsWith('-') || isHelpRequest(argv)) return null;
  // PAN-7201: a question that does not stop the agent is asked with the agent's own token.
  if (isQuestionForm(argv)) return null;
  // PAN-8445: a server on stdio can only run here, and the fence of a managed bot refuses every `/api/self/*`.
  if (argv[0] === 'mcp' && argv[1] === 'serve') return null;
  const call = deps.fetch ?? ((path: string, init?: RequestInit) => dashboardFetch(path, init, env));
  const out = deps.stdout ?? ((text: string) => void process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => void process.stderr.write(text));

  const body = await requestBody(argv, { readFile: deps.readFile ?? ((path) => readFile(path, 'utf8')), readStdin: deps.readStdin ?? readAllStdin });
  let response: Response;
  try {
    response = await call('/api/self/cli', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    // No dashboard (or no agent socket and no TCP): run the verb locally; a verb that needs the
    // dashboard reports that itself.
    return null;
  }
  let answer = (await response.json().catch(() => ({}))) as JobAnswer;
  if (response.status === 404 && answer.code === 'verb-not-forwarded') return null;
  // An older dashboard without the route, or a credential it refuses: run locally, as before.
  if (response.status === 401 || response.status === 503 || (response.status === 404 && answer.code === undefined)) return null;

  while (response.ok && answer.status === 'running' && answer.jobId) {
    response = await call(`/api/self/jobs/${encodeURIComponent(answer.jobId)}/wait`, { method: 'GET' });
    answer = (await response.json().catch(() => ({}))) as JobAnswer;
    if (response.status === 404 && answer.code === 'unknown-job') {
      err('pan: forwarded job lost (dashboard restarted?); re-run the command\n');
      return FORWARDED_JOB_LOST_EXIT;
    }
  }
  if (!response.ok) {
    err(`pan: ${answer.error ?? `dashboard answered HTTP ${response.status}`}${answer.code ? ` (${answer.code})` : ''}\n`);
    return 1;
  }
  if (answer.stdout) out(answer.stdout);
  if (answer.stderr) err(answer.stderr);
  if (answer.error) err(`pan: ${answer.error}\n`);
  return typeof answer.exitCode === 'number' ? answer.exitCode : 1;
}
