/**
 * PAN-7439: the reads of agents. The `gh` shim lets the real `gh` ask this server (`launcher-gh-local-door.ts`), and the
 * server asks GitHub over its one connection, with the token of the `gh` user, as `gh` itself does.
 *
 * Equal reads under way become one request, and an answer is kept for 30 s, but never past a change of its repository.
 * An agent that wrote or pushed lately says `fresh` and always gets an answer of its own.
 *
 * Only reads are answered. For everything else, and for every failure of ours, `gh` hears `overdeck-ask-directly` and the
 * shim runs it once more without the server. So an agent's write never comes through here.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';

import { classifyGitHubRefusal } from '../../lib/github-quota/classify.js';
import { familyForRestPath, opForRestPath } from '../../lib/github-quota/family.js';
import { GITHUB_API_HOST, gitHubFetch, gitHubNetworkCall } from '../../lib/github-quota/github-door.js';
import { queueLedgerEntry, type LedgerEntryInput } from '../../lib/github-quota/ledger.js';
import { AGENT_ID, ASK_DIRECTLY, askedAgeFile } from '../../lib/github-quota/local-door-protocol.js';
import { recordGitHubRefusal } from '../../lib/github-quota/pause-gate.js';
import { rateLimitHeaderFields } from '../../lib/github-quota/rest-meter.js';
import { getGhUserToken, noteGhTokenRefused } from '../../lib/github-quota/user-token.js';
import { gitHubLocalStateForDisplay, type GitHubLocalState } from '../../lib/github-state/local-state.js';
import { withDeliberateLane } from '../../lib/network/network-call.js';
import { bodyOf, headersOf, wholeAnswer, withinTurnLimit, type GitHubAnswer } from './github-socket-answer.js';

const KEPT_MS = 30_000;
/** What `gh` asks to learn which fields GitHub has. */
const FEATURES_KEPT_MS = 24 * 60 * 60_000;
const KEPT_MAX = 200;
const KEPT_BYTES_MAX = 1024 * 1024;
const REQUEST_LIMIT_MS = 60_000;

interface Question { method: string; path: string; headers: Record<string, string>; body: Buffer | null; agent: string; token: string }
interface Read { answer: Promise<GitHubAnswer>; askedAt: number; endedAt: number | null; keptMs: number; repository: string | null }

const reads = new Map<string, Read>();
/** When a repository last changed; `''` stands for any of them. */
const changedAt = new Map<string, number>();
let watched: { state: GitHubLocalState; stop: () => void } | null = null;

/** Follows the local state of this process. False: nobody would tell of a change, so nothing may be kept. */
function hearsOfChanges(): boolean {
  // The registered one itself; `gitHubLocalState()` is a new object every time.
  const state = gitHubLocalStateForDisplay();
  if (state === (watched?.state ?? null)) return state !== null;
  watched?.stop();
  reads.clear();
  watched = state && {
    state,
    stop: state.onChange((repositories) => {
      const now = Date.now();
      for (const repository of ['', ...repositories]) changedAt.set(repository.toLowerCase(), now);
    }),
  };
  return state !== null;
}

/** The repository that a read is about, or null when it does not say. */
function repositoryOf(path: string, variables: Record<string, unknown> | undefined): string | null {
  const [, rest] = /^\/repos\/([^/?]+\/[^/?]+)/.exec(path) ?? [];
  const { owner, repo, name } = variables ?? {};
  const repository = rest ?? (typeof owner === 'string' && typeof (repo ?? name) === 'string' ? `${owner}/${String(repo ?? name)}` : null);
  return repository?.toLowerCase() ?? null;
}

/** The variables of a GraphQL read, or null when the text could change something. Rather too strict: `gh` then asks itself. */
function readVariables(body: Buffer | null): Record<string, unknown> | null {
  const { query, variables } = JSON.parse(String(body)) as { query?: unknown; variables?: Record<string, unknown> | null };
  return typeof query === 'string' && !/\b(?:mutation|subscription)\b/.test(query) ? variables ?? {} : null;
}

function record(question: Question, answer: GitHubAnswer): void {
  const { method, path, agent } = question;
  const { status } = answer;
  const headers = new Headers(answer.headers);
  const graphql = path === '/graphql';
  const bucket = graphql ? 'graphql' as const : 'rest' as const;
  const line: LedgerEntryInput = {
    kind: 'call', caller: 'agent', agent, pool: 'user', bucket, cost: 1, estimated: graphql, outcome: status < 400 ? 'ok' : 'error',
    family: graphql ? 'graphql' : familyForRestPath(path), op: opForRestPath(method, path), status, ...rateLimitHeaderFields(headers),
  };
  const refusal = status < 400 ? null : classifyGitHubRefusal({ status, message: String(answer.body), headers, family: line.family });
  if (refusal) void recordGitHubRefusal({ pool: 'user', bucket, caller: 'agent', refusal, ledger: line }).catch(() => undefined);
  else queueLedgerEntry(line);
}

/** Sends it. A person or an agent waits for it, so the budget never refuses it. */
async function askGitHub(question: Question): Promise<GitHubAnswer> {
  const { method, path, headers, body, token } = question;
  const graphql = path === '/graphql';
  const limit = { pool: 'user' as const, bucket: graphql ? 'graphql' as const : 'rest' as const, family: graphql ? 'graphql' as const : familyForRestPath(path) };
  const answer = await withinTurnLimit((signal, atTurn) => withDeliberateLane(() => gitHubNetworkCall({ caller: 'agent', write: false, signal, limit }, async () => {
    atTurn();
    return wholeAnswer(await gitHubFetch(fetch, `https://${GITHUB_API_HOST}${path}`, {
      // `gh` follows a redirect itself.
      method, headers: { ...headers, authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_LIMIT_MS), ...(body ? { body: new Uint8Array(body) } : {}),
    }));
  })));
  record(question, answer);
  if (answer.status === 401) {
    noteGhTokenRefused(token);
    throw new Error('the gh login was refused');
  }
  return answer;
}

/** An equal read that is under way or kept, if it still says what GitHub says. */
function usable(read: Read | undefined): read is Read {
  if (!read || (read.endedAt !== null && Date.now() - read.endedAt >= read.keptMs)) return false;
  return read.keptMs === FEATURES_KEPT_MS || read.askedAt > (changedAt.get(read.repository ?? '') ?? 0);
}

function ask(key: string, question: Question, keptMs: number, repository: string | null, keep: boolean): Read {
  const read: Read = { answer: askGitHub(question), askedAt: Date.now(), endedAt: null, keptMs, repository };
  const forget = () => { if (reads.get(key) === read) reads.delete(key); };
  reads.delete(key);
  reads.set(key, read);
  if (reads.size > KEPT_MAX) reads.delete(reads.keys().next().value!);
  read.answer.then(({ status, body }) => {
    read.endedAt = Date.now();
    if (!keep || status !== 200 || body.length > KEPT_BYTES_MAX) forget();
  }, forget);
  return read;
}

/** One `gh` command can make several requests: the oldest answer counts. The shim shows it and removes the file. */
async function noteAge(agent: string, ageMs: number): Promise<void> {
  const seconds = Math.floor(ageMs / 1_000);
  if (seconds < 1) return;
  const file = askedAgeFile(agent);
  const before = Number(await readFile(file, 'utf-8').catch(() => '0'));
  if (before >= seconds) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${seconds}\n`);
}

async function answerFor(request: IncomingMessage): Promise<GitHubAnswer | null> {
  const { method = '', url: path = '' } = request;
  const [, agent, mode] = /^(?:token|bearer) overdeck\.(.+)\.(kept|fresh)$/i.exec(request.headers.authorization ?? '') ?? [];
  if (request.headers.host !== GITHUB_API_HOST || !agent || !AGENT_ID.test(agent)) return null;
  const body = await bodyOf(request);
  const graphql = method === 'POST' && path === '/graphql';
  if (!graphql && method !== 'GET' && method !== 'HEAD') return null;
  const variables = graphql ? readVariables(body) : undefined;
  if (variables === null) return null;
  const token = await getGhUserToken();
  if (token === null) return null;

  const question: Question = { method, path, headers: headersOf(request), body, agent, token };
  const aboutFeatures = request.headers['gh-feature-detection'] === 'true';
  const keep = hearsOfChanges();
  if (mode === 'fresh' && !aboutFeatures) return askGitHub(question);
  const key = createHash('sha256').update(JSON.stringify([method, path, request.headers.accept, request.headers['graphql-features'], String(body ?? '')])).digest('hex');
  const known = reads.get(key);
  if (!usable(known)) return ask(key, question, aboutFeatures ? FEATURES_KEPT_MS : KEPT_MS, repositoryOf(path, variables), keep).answer;
  const { endedAt } = known;
  const answer = await known.answer;
  if (endedAt !== null && !aboutFeatures) await noteAge(agent, Date.now() - known.askedAt).catch(() => undefined);
  return answer;
}

/** Answers one request of an agent's `gh`. */
export async function answerAgent(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const answer = await answerFor(request).catch(() => null);
  if (answer === null) response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ message: ASK_DIRECTLY }));
  else response.writeHead(answer.status, answer.headers.flat()).end(answer.body);
}

export function forgetAgentReadsForTests(): void {
  watched?.stop();
  watched = null;
  reads.clear();
  changedAt.clear();
}
