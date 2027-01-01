/**
 * PAN-7438: the world of `github-start-budget.test.ts`: a made-up GitHub, a home of the shape measured in PAN-7419,
 * and the services that the dashboard server and its Deacon start.
 *
 * Nothing here leaves the computer. `fetch` and `gh` are replaced below the real network doors, git may only use local
 * files, and a connection to any other host is refused and reported. `gh` is a small program at the front of `PATH`.
 * It hands its arguments to this process over a socket, so the real `execFile`, trace and time limits take part.
 */
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { channel, subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import { setTimeout as realPause } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import type { GitHubLooks, GitHubStartReport } from '@overdeck/contracts';
import { vi } from 'vitest';

import type { BudgetCall, BudgetDoor } from '../../src/lib/github-quota/budget.js';
import type { WireTally } from '../../src/lib/network/wire-count.js';
import { SimulatedGh } from '../../src/lib/github-state/__tests__/simulated-gh.js';
import { SimulatedGitHub, type SimulatedPr } from '../../src/lib/github-state/__tests__/simulated-github.js';
import { answerQuery, type GraphqlObject } from './github-start-graphql.js';
import { assertSeparateModules, currentProcess, modulesOnTheirWay, runAs, separateModules, SimulatedProcess } from './github-start-modules.js';

const realFetch = globalThis.fetch;

type WireCount = typeof import('../../src/lib/network/wire-count.js');

export const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const STUCK_AFTER_MS = 30_000;
const DASHBOARD = 'http://127.0.0.1:3011';
const GITHUB = 'https://api.github.com';
/** The server's local door (PAN-7439), and the header that says here whose call a request is. The server drops it. */
const LOCAL_DOOR = 'http://overdeck-github';
const ASKED_BY = 'x-overdeck-simulated';
export const FIRST = 'acme/r1';
export const WEBHOOK_SECRET = 'simulated';
/** Those of GitHub. The first 11 are projects here, or as many as a test wants. */
export const REPOSITORIES = Array.from({ length: 100 }, (_, i) => `acme/r${i + 1}`);
/** The App has selected repositories, and not these. */
const WITHOUT_APP: ReadonlySet<string> = new Set(['acme/r9', 'acme/r10', 'acme/r11']);
/** Letters only: an issue id with a digit in its prefix is none. `STA` to `STZ`, then `SBA` and on. */
export const prefixOf = (index: number) => `S${'TBCD'[Math.floor(index / 26)]}${String.fromCharCode(65 + index % 26)}`;
const branchOf = (issue: number) => `feature/sta-${issue}`;
/** The others have no `ci.yml`. */
const WITH_CI = new Set(REPOSITORIES.slice(0, 5));
const WAITING = Array.from({ length: 25 }, (_, i) => 100 + i);
/** Merged without closing their issue, so the close-out holds them. The other 14 have not waited long enough yet. */
const HELD = new Set(WAITING.slice(0, 11));
export const OPEN_PRS = [900, 901, 902, 903, 904];
/** Overdeck is down this long between two lives. */
const DOWN_FOR = 10 * MINUTE;
const FIRST_CLOSED = 2_000;
/** Closed before the ticket list begins. An order book still names them. */
export const OLD_TICKETS = Array.from({ length: 10 }, (_, i) => 60 + i);
/** More than the pulse (30) and the list of finished ones (100) ask for. */
const FINISHED_PRS = 120;
/** Linked to a conversation, and older than all of those. */
const OLD_LINKED_PRS = [50, 51];

export type ProcessName = 'server' | 'deacon';

/** One request that the made-up GitHub received. */
export interface ReceivedRequest {
  from: ProcessName | null;
  what: string;
  /** The call it belongs to; null when it passed no door. */
  call: BudgetCall | null;
  /** The server sent it for another process. */
  forwarded: boolean;
  /** The functions that asked, nearest first, as the ledger names them. */
  by: string;
  /** When it left (ms). */
  at: number;
  /** Those that it asks about. */
  repositories: string[];
}

export interface Issue { number: number; state: 'open' | 'closed'; labels: string[]; updatedAt: string }

/** The frames of the door itself. */
const AT_THE_DOOR = new Set(['enter', 'sendWithinBudget', 'watchDoor']);
/** GitHub counts whole seconds. */
export const gitHubTime = (): string => new Date().toISOString().replace(/\.\d+Z$/, 'Z'); // wall-clock-ok: the faked clock
const labelId = (name: string): string => `label-${name}`;
const labelName = (id: string): string => id.slice('label-'.length);
const LAST_PAGE = { hasNextPage: false, endCursor: null };
const noRows = { totalCount: 0, nodes: [], pageInfo: LAST_PAGE };
/** File, name and crypto requests that Node handed to its thread pool. */
const pendingFileWork = () => process.getActiveResourcesInfo().filter((name) => /^FSReq|Req(?:uest|Wrap)$/.test(name)).length;

const processName = () => (currentProcess()?.name ?? null) as ProcessName | null;

/** The requests of `gh` are found by the process that sent them, those of `fetch` by the tally around it. */
type Sender = { tally: WireTally | null; from: ProcessName | null };
/** `asker`: who asked the server to send it. */
type Received = { what: string; repositories: string[]; at: number; sender: Sender; asker?: Sender };
/** Named in a path, in a query, or in its variables. */
const repositoriesIn = (text: string): string[] => [...new Set([...text.matchAll(/\bacme\b[^\w]{1,8}(?:(?:name|repo)[^\w]{1,8})?(r\d+)\b/g)].map(([, name]) => `acme/${name}`))];
/** A call at the door, and the functions that made it. */
type NamedCall = { call: BudgetCall; by: string };

export class StartWorld {
  readonly github = new SimulatedGitHub();
  readonly gh = new SimulatedGh(this.github);
  readonly issues = new Map<string, Issue[]>(REPOSITORIES.map((name) => [name, []]));
  /** What nobody here knows how to answer. The test fails on it, so a new question gets an answer and not an error. */
  readonly unknown: string[] = [];
  /** Connections that were tried to anything but this computer. */
  readonly strays: string[] = [];
  readonly home: string;
  readonly repositories: string;

  #received: Received[] = [];
  readonly #callOf = new Map<WireTally, NamedCall>();
  readonly #tally = new AsyncLocalStorage<WireTally>();
  readonly #children = new Map<ChildProcess, Sender>();
  /** Jobs that a worker thread has not answered yet, by their id. */
  readonly #jobs = new Map<unknown, Worker>();
  readonly #undo: Array<() => void> = [];
  #fetches = 0;
  readonly #asked: Sender[] = [];
  readonly #asker = new AsyncLocalStorage<Sender | undefined>();
  #atLocalDoor = 0;
  #idleSince = -Infinity;
  #answers = 0;
  #pushes = 0;
  #server: Server | null = null;
  /** What only one test asks GitHub for, before everything else; null when it does not know it either. */
  extra: ((method: string, path: string, body: string) => { status: number; body: unknown } | null) | null = null;
  /** GitHub also tells of what Overdeck itself wrote. */
  onTicketWritten: ((action: string, ticket: Record<string, unknown>) => void) | null = null;
  /** The relay of GitHub's messages runs. The server sees it with its first sample of the computer, 15 seconds after a start. */
  relayRuns = false;
  serverStartedAt = 0;
  /** `GET /api/github/local-state`, answered by the server of this life. */
  localState: ((query: URLSearchParams) => Promise<{ status: number; body: unknown }>) | null = null;

  /** `projects`: how many of the repositories of GitHub are projects here. */
  constructor(readonly root: string, readonly projects = 11) {
    // As on a real computer: the App's folder lies in it, so its tokens are kept (PAN-7439).
    this.home = join(root, 'home', '.overdeck');
    this.repositories = join(root, 'projects');
  }

  /** Builds the home on disk, and puts `fetch`, `gh` and the guards in place. The clock must be faked already. */
  async build(): Promise<void> {
    const now = Date.now();
    this.#fillGitHub(now);
    this.#writeHome();
    await this.#installPrograms();
    this.#watchChildren();
    this.#watchWorkers();
    this.#watchLocalDoor();
    this.#refuseOtherHosts();
    this.#keepContextInTimers();
    this.#undo.push(separateModules());
    vi.stubGlobal('fetch', this.#fetch);
  }

  async close(): Promise<void> {
    for (const undo of this.#undo.splice(0).reverse()) undo();
    const server = this.#server;
    server?.closeAllConnections();
    if (server) await new Promise((resolve) => { server.close(resolve); });
  }

  /** The one counter that both module graphs use, because the undici channels belong to the process. It also tells this world which tally a request belongs to. */
  wireCount(real: WireCount): WireCount {
    return { ...real, withWireTally: (tally, run) => real.withWireTally(tally, () => this.#tally.run(tally, run)) };
  }

  /** A sampler that never looks at this computer. It knows of the relay alone. */
  healthSampler<Create extends (...args: never[]) => { getSnapshot: () => unknown }>(create: Create): Create {
    return ((...args: never[]) => Object.assign(create(...args), { getSnapshot: () => {
      const isRunning = this.relayRuns && Date.now() - this.serverStartedAt >= 15_000; // wall-clock-ok: the faked clock
      return { freshness: { status: isRunning ? 'fresh' : 'measuring', observedAt: new Date().toISOString() }, metrics: { accepted: { services: [{ id: 'smee-relay', status: 'running' }] } } };
    } })) as unknown as Create;
  }

  /** Notes for each tally which call it counted, and who made it. `callSite` is that of the process: it remembers callers. */
  watchDoor(door: BudgetDoor, callSite: () => string | undefined): BudgetDoor {
    const names = new WeakMap<BudgetCall, string>();
    return {
      from: door.from,
      enforced: door.enforced,
      enter: (call) => {
        names.set(call, (callSite() ?? '').split('<').filter((name) => !AT_THE_DOOR.has(name)).join('<'));
        return door.enter(call);
      },
      settle: (call, sent) => {
        this.#callOf.set(sent, { call, by: names.get(call) ?? '' });
        door.settle(call, sent);
      },
    };
  }

  /** What GitHub received since the last time this was asked. */
  takeReceived(): ReceivedRequest[] {
    const callOf = ({ tally }: Sender) => (tally && this.#callOf.get(tally)) ?? null;
    // The server sends its own calls and those of others: without a call of its own it is the asker's.
    const received = this.#received.map(({ what, repositories, at, sender, asker }) => {
      const forwarded = asker !== undefined && callOf(sender) === null;
      const by = forwarded ? asker : sender;
      const named = callOf(by);
      return { what, repositories, at, from: by.from, call: named?.call ?? null, by: named?.by ?? '', forwarded };
    });
    this.#received = [];
    return received;
  }

  /**
   * Moves the clock second by second, and after each lets all work come to rest. So neither the order of things nor
   * the count depends on how fast this computer is.
   */
  async pass(ms: number, load: () => number): Promise<void> {
    for (let spent = 0; spent < ms; spent += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      await this.settle(load);
    }
  }

  /** Waits until no request, door, child process, worker job, file read or `import()` is under way, and for a few turns nothing new began. */
  async settle(load: () => number): Promise<void> {
    let quiet = 0;
    const since = performance.now();
    while (quiet < 3) {
      await realPause(1);
      // A wait that never ends would only show as a timeout, so it says what it waits for.
      if (performance.now() - since > STUCK_AFTER_MS) { // wall-clock-ok: names what hangs; the verdict is the hang
        const children = [...this.#children.keys()].map((child) => child.spawnargs.join(' ').slice(0, 200));
        throw new Error(`the start does not come to rest: ${this.#fetches} fetches, ${this.#atLocalDoor} at the local door, ${load()} calls in the door, children: ${children.join(' | ') || 'none'}, ${this.#jobs.size} worker jobs, ${modulesOnTheirWay()} modules, ${pendingFileWork()} file requests`);
      }
      quiet = this.#fetches + this.#atLocalDoor + this.#children.size + this.#jobs.size + load() + modulesOnTheirWay() + pendingFileWork() === 0 ? quiet + 1 : 0;
    }
  }

  /** Two repositories change while Overdeck is down: a merge and a new issue in the first, a push in the second. */
  change(): void {
    const at = new Date().toISOString();
    Object.assign(this.github.pr(FIRST, OPEN_PRS[0]!), { state: 'merged', updatedAt: at });
    this.issues.get(FIRST)!.push({ number: 300, state: 'open', labels: ['planned'], updatedAt: at });
    Object.assign(this.github.repositories.get(FIRST)!, { head: { sha: 'main-2', rollup: 'SUCCESS' } });
    Object.assign(this.github.repositories.get('acme/r2')!, { head: { sha: 'main-2', rollup: 'SUCCESS' } });
  }

  /** Closed tickets of the last days, each with a branch, as a repository has after a busy week (PAN-7637). After `build`. */
  addClosedTickets(count: number): void {
    const numbers = Array.from({ length: count }, (_, i) => FIRST_CLOSED + i);
    const at = Date.now() - 2 * DAY; // wall-clock-ok: the faked clock
    this.issues.get(FIRST)!.push(...numbers.map((number): Issue => ({ number, state: 'closed', labels: ['substrate-improvement'], updatedAt: new Date(at - number * MINUTE).toISOString() })));
    const long = new Date(at - 60 * DAY).toISOString();
    this.issues.get(FIRST)!.push(...OLD_TICKETS.map((number): Issue => ({ number, state: 'closed', labels: [], updatedAt: long })));
    this.github.repositories.get(FIRST)!.prs.push(...OLD_TICKETS.map((number): SimulatedPr => ({ number: 3_000 + number, state: 'merged', branch: branchOf(number), updatedAt: long })));
    execFileSync('git', ['update-ref', '--stdin'], { cwd: join(this.repositories, 'r1'), input: numbers.map((number) => `create refs/heads/${branchOf(number)} refs/heads/main\n`).join('') });
  }

  /** Keeps GitHub, the disk and the clock as they are between two lives. Returns what puts them back. */
  snapshot(): () => void {
    const [copy, now] = [join(this.root, 'snapshot'), Date.now()]; // wall-clock-ok: the faked clock
    // In one copy: both hold the same lists of tickets.
    const { repositories, issues } = structuredClone({ repositories: this.github.repositories, issues: this.issues });
    const folders = ['home', 'projects'].map((name) => [join(this.root, name), join(copy, name)] as const);
    for (const [from, to] of folders) cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    return () => {
      for (const [from, to] of folders) {
        rmSync(from, { recursive: true, force: true });
        cpSync(to, from, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      }
      this.github.repositories.clear();
      for (const [name, repository] of repositories) this.github.repositories.set(name, repository);
      for (const [name, tickets] of issues) this.issues.set(name, tickets);
      this.#idleSince = -Infinity;
      vi.setSystemTime(now);
    };
  }

  /** While Overdeck is down one ticket gets a label, and somebody pushes to main. */
  changeWhileDown(): void {
    this.#pushes += 1;
    Object.assign(this.github.repositories.get(FIRST)!, { head: { sha: `main-pushed-${this.#pushes}`, rollup: 'SUCCESS' } });
    Object.assign(this.issues.get(FIRST)![0]!, { labels: ['in-progress', 'bug'], updatedAt: new Date().toISOString() });
  }

  /** The tickets of the statistics were last read in full `days` ago, as at 12:42 on 2026-12-27. Between two lives. */
  ageKeptAnswers(days: number): void {
    const file = join(this.home, 'github-quota', 'kept-pages.json');
    const saved = JSON.parse(readFileSync(file, 'utf-8')) as { entries: Record<string, { value: Record<string, unknown> }> };
    const entry = saved.entries[`substrate:${FIRST}`];
    if (!entry) throw new Error(`nothing is kept of the statistics, only ${Object.keys(saved.entries).join(', ')}`);
    for (const at of ['allAt', 'asOf']) entry.value[at] = Number(entry.value[at]) - days * DAY;
    writeFileSync(file, JSON.stringify(saved));
  }

  // ─── GitHub ───────────────────────────────────────────────────────────────

  #fillGitHub(now: number): void {
    const ago = (ms: number) => new Date(now - ms).toISOString();
    for (const name of REPOSITORIES) {
      this.github.add(name, { issues: this.issues.get(name)!, head: { sha: 'main-1', rollup: WITH_CI.has(name) ? 'SUCCESS' : null } });
      this.issues.get(name)!.push(
        { number: 1, state: 'open', labels: ['in-progress'], updatedAt: ago(2 * DAY) },
        { number: 2, state: 'open', labels: ['planned'], updatedAt: ago(3 * DAY) },
        { number: 3, state: 'closed', labels: ['in-review'], updatedAt: ago(4 * DAY) },
      );
    }
    const { prs, checks } = this.github.repositories.get(FIRST)!;
    for (const number of WAITING) {
      const mergedAt = ago(HELD.has(number) ? 5 * DAY : 10 * MINUTE);
      this.issues.get(FIRST)!.push({ number, state: 'open', labels: ['verifying-on-main'], updatedAt: mergedAt });
      prs.push({ number: 1_000 + number, state: 'merged', branch: branchOf(number), updatedAt: mergedAt });
    }
    for (const [index, number] of OPEN_PRS.entries()) {
      this.issues.get(FIRST)!.push({ number, state: 'open', labels: ['in-review'], updatedAt: ago(DAY) });
      prs.push({ number, branch: branchOf(number), updatedAt: ago(DAY), reviewDecision: index < 2 ? 'APPROVED' : null });
      checks[`sha-${number}`] = [{ id: number, name: 'test', status: 'completed', conclusion: index === 4 ? 'failure' : 'success' }];
    }
    for (let i = 0; i < FINISHED_PRS; i += 1) prs.push({ number: 400 + i, state: 'merged', branch: `chore/${i}`, updatedAt: ago(2 * DAY + i * MINUTE) });
    for (const number of OLD_LINKED_PRS) prs.push({ number, state: 'merged', branch: `chore/old-${number}`, updatedAt: ago(60 * DAY) });
    this.gh.other = (args) => this.#ghOther(args);
    this.gh.workingCopy = FIRST;
  }

  #dontKnow(what: string): void {
    if (!this.unknown.includes(what)) this.unknown.push(what);
  }

  /** A ticket as the REST API and the messages of GitHub carry it. */
  restIssue(repository: string, { number, state, labels, updatedAt }: Issue): Record<string, unknown> {
    return {
      id: number, number, state, title: `Issue ${number}`, body: '', labels: labels.map((name) => ({ name })), updated_at: updatedAt, created_at: updatedAt,
      closed_at: state === 'closed' ? updatedAt : null, state_reason: null, html_url: `https://github.com/${repository}/issues/${number}`,
      user: { login: 'octo' }, assignee: null, assignees: [], comments: 0, milestone: null,
    };
  }

  /** The answer to `GET <path>`. */
  #rest(path: string): { status: number; body: unknown; next: string | null } {
    const url = new URL(path.replace(/^\//, ''), `${GITHUB}/`);
    const ok = (body: unknown) => ({ status: 200, body, next: null });
    const missing = { status: 404, body: { message: 'Not Found' }, next: null };
    const extra = this.extra?.('GET', url.pathname, '');
    if (extra) return { ...extra, next: null };
    if (url.pathname === '/app') return ok({ id: 1, slug: 'overdeck-simulated', name: 'Overdeck', permissions: {}, events: [] });
    if (url.pathname === '/app/installations') return ok([{ id: 1, account: { login: 'acme' }, repository_selection: 'selected' }]);
    if (url.pathname === '/installation/repositories') return ok({ repositories: REPOSITORIES.filter((name) => !WITHOUT_APP.has(name)).map((name) => ({ full_name: name })) });
    if (url.pathname === '/user') return ok({ login: 'octo', id: 1 });
    if (url.pathname === '/rate_limit') {
      const limit = { limit: 5_000, remaining: 4_900, used: 100, reset: Math.floor(Date.now() / 1_000) + 3_600 };
      return ok({ resources: { core: limit, graphql: limit, search: { ...limit, limit: 30, remaining: 30 } }, rate: limit });
    }
    const [, name, rest = ''] = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname) ?? [];
    const repository = name === undefined ? undefined : this.github.repositories.get(name.toLowerCase());
    if (!repository || name === undefined) {
      this.#dontKnow(`GET ${path}`);
      return missing;
    }
    if (rest === '') return ok({ id: 1, name: name.split('/')[1], full_name: name, default_branch: 'main', private: false, permissions: { push: true } });
    if (rest === '/issues') {
      const { state = 'open', labels, since, sort, direction, per_page: size = '30', page = '1' } = Object.fromEntries(url.searchParams) as Record<string, string | undefined>;
      const order = (issue: Issue) => (sort === 'updated' ? Date.parse(issue.updatedAt) : issue.number) * (direction === 'asc' ? 1 : -1);
      const all = this.issues.get(name)!.filter((issue) => (state === 'all' || issue.state === state)
        && (labels === undefined || labels.split(',').every((label) => issue.labels.includes(label)))
        && (since === undefined || issue.updatedAt >= since)).sort((a, b) => order(a) - order(b));
      const end = Number(page) * Number(size);
      url.searchParams.set('page', String(Number(page) + 1));
      return { ...ok(all.slice(end - Number(size), end).map((issue) => this.restIssue(name, issue))), next: all.length > end ? `${url.pathname.slice(1)}${url.search}` : null };
    }
    const issue = /^\/issues\/(\d+)$/.exec(rest);
    if (issue) {
      const found = this.issues.get(name)!.find(({ number }) => number === Number(issue[1]));
      return found ? ok(this.restIssue(name, found)) : missing;
    }
    if (rest === '/branches/main') return ok({ name: 'main', commit: { sha: repository.head.sha } });
    if (/^\/actions\/workflows\/[^/]+\/runs$/.test(rest) || rest === '/actions/runs') {
      if (!WITH_CI.has(name)) return rest === '/actions/runs' ? ok({ total_count: 0, workflow_runs: [] }) : missing;
      const { sha } = repository.head;
      const at = new Date(Date.now() - DAY).toISOString();
      return ok({ total_count: 1, workflow_runs: [{
        id: 1, name: 'CI', path: '.github/workflows/ci.yml', head_branch: 'main', head_sha: sha, check_suite_id: 1, status: 'completed', conclusion: 'success',
        event: 'push', run_attempt: 1, html_url: `https://github.com/${name}/actions/runs/1`, created_at: at, updated_at: at, run_started_at: at,
      }] });
    }
    if (/^\/pulls\/\d+\/(?:reviews|comments|files|commits)$/.test(rest)) return ok([]);
    const head = url.searchParams.get('head');
    if (rest === '/pulls' && head !== null) {
      const rows = repository.prs.filter((pr) => pr.branch === head.replace(/^[^:]+:/, '') && (url.searchParams.get('state') === 'all' || (pr.state ?? 'open') === 'open'));
      return ok(rows.map(({ number }) => this.github.answerRest(name, `repos/${name}/pulls/${number}`)!.body));
    }
    if (/^\/pulls(?:\/\d+)?$/.test(rest) || /^\/commits\/[^/]+\/(?:check-runs|status)$/.test(rest)) {
      const answer = this.github.answerRest(name, url.pathname + url.search);
      return answer === null ? missing : { status: 200, body: answer.body, next: answer.nextPath };
    }
    if (rest === '/installation') return WITHOUT_APP.has(name.toLowerCase()) ? missing : ok({ id: 1, account: { login: 'acme' }, permissions: {}, events: [] });
    // Neither the branch rules nor the workflow file are here.
    if (/^\/(?:branches\/[^/]+\/protection|contents\/|rules\/branches\/)/.test(rest)) return missing;
    this.#dontKnow(`GET ${path}`);
    return missing;
  }

  #graphqlIssue(repository: string, { number, state, labels, updatedAt }: Issue): GraphqlObject {
    const pr = this.github.repositories.get(repository)!.prs.find((candidate) => candidate.branch === branchOf(number) && candidate.state === 'merged');
    return {
      __typename: 'Issue', id: `issue-${number}`, databaseId: number, number, title: `Issue ${number}`, body: '', state: state.toUpperCase(), stateReason: null, updatedAt, createdAt: updatedAt,
      closedAt: state === 'closed' ? updatedAt : null, url: `https://github.com/${repository}/issues/${number}`, author: { login: 'octo' },
      assignees: { nodes: [] }, labels: { totalCount: labels.length, pageInfo: LAST_PAGE, nodes: labels.map((name) => ({ id: labelId(name), name, color: '', description: '' })) }, comments: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: ((closers) => ({ totalCount: closers.length, nodes: closers }))(pr && !HELD.has(number) ? [this.#graphqlPullRequest(repository, pr)] : []),
      // As GitHub does: what is closed and has a merged pull request was closed by it (PAN-7618 asks who did).
      timelineItems: ({ itemTypes }) => ({ nodes: String(itemTypes).includes('CLOSED_EVENT') && state === 'closed' && pr ? [{ closer: { __typename: 'PullRequest', number: pr.number, merged: true } }] : [] }),
      repository: { nameWithOwner: repository },
    };
  }

  /** Changes of a ticket by its GraphQL id. Tickets of the first repository only. */
  #changeTicket(input: unknown, labels: (issue: Issue, ids: string[]) => string[], state?: Issue['state']): GraphqlObject | null {
    const { labelableId, issueId, labelIds = [] } = input as { labelableId?: string; issueId?: string; labelIds?: string[] };
    const issue = this.issues.get(FIRST)!.find(({ number }) => `issue-${number}` === (labelableId ?? issueId));
    if (!issue) return null;
    Object.assign(issue, { labels: labels(issue, labelIds), updatedAt: gitHubTime(), ...(state ? { state } : {}) });
    this.onTicketWritten?.(state ? 'reopened' : 'labeled', this.restIssue(FIRST, issue));
    return { clientMutationId: null };
  }

  #graphqlPullRequest(repository: string, { number, state = 'open', branch = '', sha = `sha-${number}`, updatedAt = '', reviewDecision = null, mergeable = true }: SimulatedPr): GraphqlObject {
    const [owner, name] = repository.split('/');
    const rows = (this.github.repositories.get(repository)!.checks[sha] ?? []).map((check) => ({
      __typename: 'CheckRun', name: check.name, status: check.status.toUpperCase(), conclusion: check.conclusion?.toUpperCase() ?? null, detailsUrl: null, startedAt: updatedAt, completedAt: updatedAt, checkSuite: null,
    }));
    return {
      number, state: state.toUpperCase(), title: `PR ${number}`, body: '', url: `https://github.com/${repository}/pull/${number}`, isDraft: false, updatedAt,
      createdAt: updatedAt, mergedAt: state === 'merged' ? updatedAt : null, closedAt: state === 'open' ? null : updatedAt, mergeCommit: state === 'merged' ? { oid: `merge-${number}`, statusCheckRollup: null } : null, mergeStateStatus: 'CLEAN',
      additions: 1, deletions: 0, changedFiles: 1, files: noRows, headRefName: branch, headRefOid: sha, baseRefName: 'main', author: { __typename: 'User', id: 'U_1', login: 'octo', name: 'Octo' },
      reviewDecision, mergeable: mergeable === null ? 'UNKNOWN' : mergeable ? 'MERGEABLE' : 'CONFLICTING', isCrossRepository: false,
      commits: { totalCount: 1, pageInfo: LAST_PAGE, nodes: [{ commit: { oid: sha, messageHeadline: `PR ${number}`, messageBody: '', authors: noRows, committedDate: updatedAt, authoredDate: updatedAt, statusCheckRollup: rows.length === 0 ? null : { contexts: { totalCount: rows.length, nodes: rows, pageInfo: LAST_PAGE } } } }] },
      repository: { nameWithOwner: repository }, headRepository: { name, owner: { login: owner } }, reviewThreads: noRows,
      reviews: noRows, comments: noRows, reviewRequests: noRows, labels: noRows, closingIssuesReferences: noRows,
    };
  }

  #graphqlRepository(repository: string): GraphqlObject {
    const { prs, head } = this.github.repositories.get(repository)!;
    const connection = (nodes: unknown[], first: unknown, after?: unknown) => {
      const from = Number(after ?? 0);
      const to = from + (typeof first === 'number' ? first : 100);
      return { totalCount: nodes.length, nodes: nodes.slice(from, to), pageInfo: { hasNextPage: nodes.length > to, endCursor: String(to) } };
    };
    const listed = (value: unknown): string[] | null => (value === undefined || value === null ? null : [value].flat().map(String));
    return {
      nameWithOwner: repository, hasIssuesEnabled: true,
      defaultBranchRef: { name: 'main', target: { oid: head.sha } },
      ref: { branchProtectionRule: null },
      label: ({ name }) => ({ id: labelId(String(name)) }),
      issueOrPullRequest: ({ number }) => {
        const issue = this.issues.get(repository)!.find((candidate) => candidate.number === number);
        return issue ? this.#graphqlIssue(repository, issue) : null;
      },
      refs: ({ query, first }) => connection(prs.filter((pr) => (pr.state ?? 'open') === 'open' && pr.branch.includes(String(query)))
        .map((pr) => ({ name: pr.branch, target: { __typename: 'Commit', oid: pr.sha, associatedPullRequests: { totalCount: 1, nodes: [this.#graphqlPullRequest(repository, pr)] } } })), first),
      issue: ({ number }) => {
        const issue = this.issues.get(repository)!.find((candidate) => candidate.number === number);
        return issue ? this.#graphqlIssue(repository, issue) : null;
      },
      issues: ({ states, labels, first, after, filterBy }) => connection(this.issues.get(repository)!
        .filter((issue) => Date.parse(issue.updatedAt) >= Date.parse((filterBy as { since?: string } | undefined)?.since ?? '1970-01-01T00:00:00Z'))
        .filter((issue) => listed(states)?.includes(issue.state.toUpperCase()) ?? true)
        .filter((issue) => listed(labels)?.some((label) => issue.labels.includes(label)) ?? true)
        .map((issue) => this.#graphqlIssue(repository, issue)), first, after),
      pullRequest: ({ number }) => {
        const pr = prs.find((candidate) => candidate.number === number);
        return pr ? this.#graphqlPullRequest(repository, pr) : null;
      },
      pullRequests: ({ states, headRefName, first }) => connection(prs
        .filter((pr) => listed(states)?.includes((pr.state ?? 'open').toUpperCase()) ?? true)
        .filter((pr) => headRefName === undefined || headRefName === null || pr.branch === headRefName)
        .map((pr) => this.#graphqlPullRequest(repository, pr)), first),
    };
  }

  #graphql(query: string, variables: Record<string, unknown>): { data: unknown; errors?: unknown[] } {
    // The queries of the reader of the GitHub state are those that the simulated GitHub reads itself.
    if (/^r0:repository\(owner:/m.test(query) || query.startsWith('query Checks')) return this.github.answerGraphql(query);
    try {
      return { data: answerQuery(query, variables, {
        rateLimit: { cost: 1, remaining: 4_900, limit: 5_000, resetAt: new Date(Date.now() + 60 * MINUTE).toISOString(), nodeCount: 1 },
        viewer: { login: 'octo' },
        repository: ({ owner, name }) => {
          const repository = `${String(owner)}/${String(name)}`.toLowerCase();
          return this.github.repositories.has(repository) ? this.#graphqlRepository(repository) : null;
        },
        addLabelsToLabelable: ({ input }) => this.#changeTicket(input, (issue, ids) => [...new Set([...issue.labels, ...ids.map(labelName)])]),
        removeLabelsFromLabelable: ({ input }) => this.#changeTicket(input, (issue, ids) => issue.labels.filter((name) => !ids.includes(labelId(name)))),
        reopenIssue: ({ input }) => this.#changeTicket(input, (issue) => issue.labels, 'open'),
        // Only the issues that a merged pull request closes are searched, and those here carry the label already.
        search: () => ({ issueCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }),
      }) };
    } catch (error) {
      this.#dontKnow(`${error instanceof Error ? error.message : String(error)} in ${query.replace(/\s+/g, ' ').slice(0, 200)}`);
      return { data: null, errors: [{ message: 'not simulated' }] };
    }
  }

  // ─── fetch ────────────────────────────────────────────────────────────────

  readonly #fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (typeof input === 'string' && input.startsWith(`${LOCAL_DOOR}/`)) return this.#askLocalDoor(input, init);
    const request = new Request(input, init);
    const url = new URL(request.url);
    init.signal?.throwIfAborted();
    // The Deacon's question can wait for the next pulse, so for the clock: it does not count as busy.
    if (url.port === '3011') return this.#askDashboard(url);
    this.#fetches += 1;
    try {
      if (url.origin !== GITHUB) {
        this.strays.push(`fetch ${request.url}`);
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${url.host}`), { code: 'ENOTFOUND' }) });
      }
      const body = request.method === 'GET' ? '' : await request.text();
      this.#publish(url, request.method);
      const what = body.includes('"query"') ? `POST graphql ${body.replace(/\\n|\s+/g, ' ').slice(0, 160)}` : `${request.method} ${url.pathname}${url.search}`;
      this.#received.push({ what, repositories: repositoriesIn(`${url.pathname} ${body}`), at: Date.now(), sender: { tally: this.#tally.getStore() ?? null, from: processName() }, asker: this.#asker.getStore() });
      return this.#answerFetch(request, url, body);
    } finally {
      this.#fetches -= 1;
      this.#idleSince = Date.now();
    }
  };

  /** Over the real socket to the real server. */
  async #askLocalDoor(url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set(ASKED_BY, String(this.#asked.push({ tally: this.#tally.getStore() ?? null, from: processName() }) - 1));
    this.#atLocalDoor += 1;
    try {
      return await realFetch(url, { ...init, headers });
    } finally {
      this.#atLocalDoor -= 1;
    }
  }

  /** What the server does for a request of its local door knows who asked. */
  #watchLocalDoor(): void {
    const onRequest = (message: unknown) => {
      const { request } = message as { request: IncomingMessage };
      this.#asker.enterWith(this.#asked[Number(request.headers[ASKED_BY] ?? NaN)]);
    };
    subscribe('http.server.request.start', onRequest);
    this.#undo.push(() => { unsubscribe('http.server.request.start', onRequest); });
  }

  /** As undici does: one message for each request, and one for each connection that is opened. A free one is used again for 25 seconds, as in `connection.ts`. */
  #publish(url: URL, method: string): void {
    channel('undici:request:create').publish({ request: { origin: url.origin, path: url.pathname, method } });
    if (this.#fetches === 1 && Date.now() - this.#idleSince < 25_000) return; // wall-clock-ok: the faked clock
    channel('undici:client:beforeConnect').publish({ connectParams: { host: url.host, hostname: url.hostname, protocol: url.protocol, port: url.port } });
  }

  async #askDashboard(url: URL): Promise<Response> {
    // This dashboard serves none of the projects, so no close-out waits for a deploy of it.
    if (url.pathname === '/api/health') return Response.json({ repoRoot: '/simulated', buildCommit: 'simulated' });
    if (url.pathname !== '/api/github/local-state' || this.localState === null) return Response.json({ error: 'not simulated' }, { status: 503 });
    const { status, body } = await this.localState(url.searchParams);
    return Response.json(body, { status });
  }

  #answerFetch(request: Request, url: URL, body: string): Response {
    const limits = (resource: string) => ({
      'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4900', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1_000) + 3_600), 'x-ratelimit-resource': resource,
    });
    if (url.pathname === '/graphql') {
      const { query, variables = {} } = JSON.parse(body) as { query: string; variables?: Record<string, unknown> };
      return Response.json(this.#graphql(query, variables), { headers: limits('graphql') });
    }
    if (request.method === 'POST' && url.pathname === '/app/installations/1/access_tokens') {
      const permissions = { contents: 'write', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'write', actions: 'write', metadata: 'read' };
      return Response.json({ token: 'ghs_simulated', expires_at: new Date(Date.now() + 60 * MINUTE).toISOString(), permissions, repository_selection: 'all' }, { status: 201 });
    }
    if (request.method !== 'GET') {
      const written = this.extra?.(request.method, url.pathname, body);
      if (written) return Response.json(written.body, { status: written.status, headers: limits('core') });
      this.#dontKnow(`${request.method} ${url.pathname}`);
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    const answer = this.#rest(url.pathname + url.search);
    const text = JSON.stringify(answer.body);
    const etag = `"${text.length}-${[...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1_000_000_007, 7)}"`;
    const headers = { ...limits('core'), etag, ...(answer.next === null ? {} : { link: `<${GITHUB}/${answer.next}>; rel="next"` }) };
    if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
    return new Response(text, { status: answer.status, headers: { ...headers, 'content-type': 'application/json' } });
  }

  // ─── gh ───────────────────────────────────────────────────────────────────

  /** What `gh <args>` prints and how many requests that took it. */
  #runGh(args: string[]): { stdout: string; stderr: string; code: number; urls: string[] } {
    const done = (stdout: string, urls: string[]) => ({ stdout, stderr: '', code: 0, urls });
    if (args[0] === 'auth') return done(args[1] === 'token' ? 'gho_simulated\n' : 'Logged in to github.com account octo\n', []);
    if (args[0] === '--version') return done('gh version 2.108.0 (2026-12-16)\n', []);
    if (args[0] === 'api' && args.includes('graphql')) {
      const fields = Object.fromEntries(args.flatMap((arg, i) => {
        const [, name, value] = (args[i - 1] === '-f' || args[i - 1] === '-F' ? /^(\w+)=([\s\S]*)$/.exec(arg) : null) ?? [];
        return name === undefined ? [] : [[name, args[i - 1] === '-F' && /^\d+$/.test(value!) ? Number(value) : value]];
      })) as Record<string, unknown> & { query: string };
      const answer = this.#graphql(fields.query, fields);
      const errors = (answer.errors ?? []) as Array<{ message: string }>;
      return { stdout: JSON.stringify(answer), stderr: errors.map(({ message }) => `gh: ${message}\n`).join(''), code: errors.length > 0 ? 1 : 0, urls: ['graphql'] };
    }
    if (args[0] === 'api') {
      const path = args.find((arg, i) => i > 0 && !arg.startsWith('-') && !['-H', '--jq', '-q', '--hostname', '-X', '--method', '--cache'].includes(args[i - 1]!))!;
      const pages: unknown[] = [];
      const urls: string[] = [];
      for (let next: string | null = path; next !== null;) {
        const answer = this.#rest(next);
        urls.push(next);
        if (answer.status !== 200) return { stdout: JSON.stringify(answer.body), stderr: `gh: Not Found (HTTP ${answer.status})\n`, code: 1, urls };
        pages.push(answer.body);
        next = args.includes('--paginate') ? answer.next : null;
      }
      const jq = args.includes('--jq') ? args[args.indexOf('--jq') + 1]! : null;
      if (jq !== null) return done(this.#jq(jq, pages), urls);
      return done(JSON.stringify(args.includes('--slurp') ? pages : pages[0]), urls);
    }
    try {
      return done(this.gh.answer(args), ['graphql']);
    } catch (error) {
      if (args[0] === 'pr' && args[1] === 'view' && !/^\d+$/.test(args[2] ?? '')) return { stdout: '', stderr: `no pull requests found for branch "${args[2]}"\n`, code: 1, urls: ['graphql'] };
      this.#dontKnow(error instanceof Error ? error.message : String(error));
      return { stdout: '', stderr: 'GraphQL: not simulated\n', code: 1, urls: ['graphql'] };
    }
  }

  /** The `--jq` filters that the services use on an answer: a path of names, or one name of each row. */
  #jq(filter: string, pages: unknown[]): string {
    const each = /^\.\[\]\.(\w+)$/.exec(filter);
    if (each) return (pages.flat() as Array<Record<string, unknown>>).map((row) => `${String(row[each[1]!])}\n`).join('');
    if (/^(?:\.\w+)+$/.test(filter)) return `${String(filter.slice(1).split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | null)?.[key], pages[0]) ?? 'null')}\n`;
    if (pages.flat().length > 0) this.#dontKnow(`gh --jq ${filter}`);
    return '';
  }

  /** The `gh` commands that `SimulatedGh` leaves to its owner. */
  #ghOther(args: string[]): unknown {
    const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    if (args[0] === 'issue' && args[1] === 'view') {
      const issue = this.issues.get(option('--repo') ?? FIRST)?.find(({ number }) => number === Number(args[2]));
      if (issue) return { ...this.#graphqlIssue(option('--repo') ?? FIRST, issue), labels: issue.labels.map((name) => ({ name })), comments: [] };
    }
    if (args[0] === 'issue' && args[1] === 'list') return [];
    return undefined;
  }

  // ─── This computer ────────────────────────────────────────────────────────

  async #installPrograms(): Promise<void> {
    const bin = join(this.root, 'bin');
    const answers = join(this.root, 'gh-answers');
    const socket = join(this.root, 'gh.sock');
    for (const dir of [bin, answers]) mkdirSync(dir, { recursive: true });
    const program = (name: string, script: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    program('gh', `set -- $(printf '%s\\0' "$@" | curl -s --unix-socket '${socket}' --data-binary @- "http://gh/$$")
cat '${answers}/'"$1.out"
if [ "$GH_DEBUG" = 1 ]; then cat '${answers}/'"$1.trace" >&2; fi
cat '${answers}/'"$1.err" >&2
exit "$2"`);
    // The patrols may look for these and find nothing, but never reach the person's own.
    for (const name of ['docker', 'herdr', 'systemctl', 'journalctl', 'flyctl', 'fly', 'claude', 'codex', 'pi', 'glab']) program(name, 'exit 1');
    // git reaches a repository through this, and only the local copy of it.
    program('ssh', `for last; do :; done
eval "set -- $last"
[ "$1" = git-upload-pack ] || exit 1
exec git-upload-pack '${join(this.root, 'remotes')}/'"$2"`);
    program('tmux', 'echo "no server running on /simulated" >&2; exit 1');

    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      request.on('end', () => {
        const args = Buffer.concat(chunks).toString('utf-8').split('\0').slice(0, -1);
        const { stdout, stderr, code, urls } = this.#runGh(args);
        const pid = Number(request.url!.slice(1));
        const sender = [...this.#children].find(([child]) => child.pid === pid)?.[1] ?? { tally: null, from: null };
        for (const url of urls) this.#received.push({ what: `gh ${args.join(' ').replace(/\s+/g, ' ').slice(0, 160)} (${url.slice(0, 60)})`, repositories: repositoriesIn(`${url} ${args.join(' ')}`), at: Date.now(), sender });
        const id = String(this.#answers += 1);
        writeFileSync(join(answers, `${id}.out`), stdout);
        writeFileSync(join(answers, `${id}.err`), stderr);
        writeFileSync(join(answers, `${id}.trace`), urls.map((url) => `* Request at now\n* Request to ${GITHUB}/${url}\n* Request took 1ms\n`).join(''));
        response.end(`${id} ${code}`);
      });
    });
    await new Promise<void>((resolve) => { this.#server!.listen(socket, resolve); });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
    vi.stubEnv('GH_DEBUG', '');
  }

  #watchChildren(): void {
    const onSpawn = (message: unknown) => {
      const { process: child } = message as { process: ChildProcess };
      this.#children.set(child, { tally: this.#tally.getStore() ?? null, from: processName() });
      const gone = () => { this.#children.delete(child); };
      child.once('close', gone).once('error', gone);
    };
    subscribe('child_process', onSpawn);
    this.#undo.push(() => { unsubscribe('child_process', onSpawn); });
  }

  /** The database worker of the server answers each `{ id }` with the same id, and before that with its progress. */
  #watchWorkers(): void {
    const post = Worker.prototype.postMessage;
    const jobs = this.#jobs;
    const watched = new WeakSet<Worker>();
    Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<typeof post>) {
      const { id, ack } = (args[0] ?? {}) as { id?: unknown; ack?: unknown };
      if (id !== undefined && ack === undefined) jobs.set(id, this);
      if (!watched.has(this)) {
        watched.add(this);
        this.on('message', (answer: { id?: unknown; progress?: unknown } | null) => { if (answer?.progress === undefined) jobs.delete(answer?.id); });
        this.once('exit', () => { for (const [job, worker] of jobs) if (worker === this) jobs.delete(job); });
      }
      return post.apply(this, args);
    };
    this.#undo.push(() => { Worker.prototype.postMessage = post; });
  }

  #refuseOtherHosts(): void {
    const connect = Socket.prototype.connect;
    const strays = this.strays;
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      const { host, path } = (typeof first === 'object' && first !== null ? first : { host: args[1] }) as { host?: string; path?: string };
      if (path !== undefined || host === undefined || ['127.0.0.1', 'localhost', '::1'].includes(host)) return Reflect.apply(connect, this, args) as Socket;
      strays.push(`connection to ${host}`);
      process.nextTick(() => this.destroy(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' })));
      return this;
    } as typeof connect;
    this.#undo.push(() => { Socket.prototype.connect = connect; });
    // No signal reaches a process that the patrols find on this computer; asking whether one lives is allowed.
    const kill = process.kill.bind(process);
    const own = () => [...this.#children.keys()].map((child) => child.pid);
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 || own().includes(pid)) return kill(pid, signal);
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    this.#undo.push(() => { spy.mockRestore(); });
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file:ssh');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '0');
  }

  /** A real timer runs in the async context it was made in; a faked one does not. The context says who asks GitHub. */
  #keepContextInTimers(): void {
    for (const name of ['setTimeout', 'setInterval'] as const) {
      const faked = globalThis[name];
      const bound = (callback: (...args: unknown[]) => void, ...rest: unknown[]) => Reflect.apply(faked, globalThis, [AsyncResource.bind(callback), ...rest]) as unknown;
      globalThis[name] = Object.assign(bound, faked) as never;
      this.#undo.push(() => { globalThis[name] = faked as never; });
    }
  }

  #writeHome(): void {
    mkdirSync(join(this.home, 'conversations'), { recursive: true });
    mkdirSync(this.repositories, { recursive: true });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' });
    const template = join(this.root, 'template');
    mkdirSync(template);
    git(template, 'init', '--quiet', '--initial-branch=main');
    writeFileSync(join(template, 'README.md'), 'A repository of the start test.\n');
    git(template, 'add', '.');
    git(template, 'commit', '--quiet', '-m', 'first');
    const projects = REPOSITORIES.slice(0, this.projects).map((name, i) => {
      const path = join(this.repositories, `r${i + 1}`);
      cpSync(template, path, { recursive: true });
      git(path, 'remote', 'add', 'origin', `git@github.com:${name}.git`);
      cpSync(join(template, '.git'), join(this.root, 'remotes', `${name}.git`), { recursive: true });
      git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      return `  r${i + 1}:\n    name: r${i + 1}\n    path: ${path}\n    github_repo: ${name}\n    issue_prefix: ${prefixOf(i)}\n    tracker: github\n`;
    });
    for (const number of OPEN_PRS) {
      const workspace = join(this.repositories, 'r1', 'workspaces', `feature-sta-${number}`);
      git(join(this.repositories, 'r1'), 'worktree', 'add', '--quiet', '-b', branchOf(number), workspace);
      git(workspace, 'push', '--quiet', join(this.root, 'remotes', `${FIRST}.git`), 'HEAD');
      mkdirSync(join(workspace, '.overdeck'), { recursive: true });
      writeFileSync(join(workspace, '.overdeck', 'pipeline.jsonl'), '');
    }
    // The App of this home (PAN-7850).
    const app = join(this.home, 'github-app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'app-id'), '1');
    writeFileSync(join(app, 'installation-id'), '1');
    writeFileSync(join(app, 'webhook-secret'), WEBHOOK_SECRET);
    writeFileSync(join(app, 'private-key.pem'), generateKeyPairSync('rsa', { modulusLength: 2_048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }));
    writeFileSync(join(this.home, 'projects.yaml'), `projects:\n${projects.join('')}`);
    writeFileSync(join(this.home, 'config.yaml'), 'tracker_keys:\n  github: ghp_simulated\n');
    // The 14 issues that were merged 10 minutes ago wait for a day, so nothing here is ever closed out.
    writeFileSync(join(this.home, 'cloister.toml'), '[close_out]\nauto = true\nauto_delay_minutes = 1440\n');
    vi.stubEnv('OVERDECK_HOME', this.home);
    vi.stubEnv('HOME', join(this.root, 'home'));
    // As on a computer where the dashboard runs, and not an agent in a workspace: a process in a workspace is no primary dashboard.
    for (const name of ['OVERDECK_AGENT_ID', 'OVERDECK_ISSUE_ID', 'OVERDECK_SESSION_TYPE', 'OVERDECK_DISABLE_DEACON']) vi.stubEnv(name, undefined);
    // `pan` loads the keys of the home from .overdeck.env before it runs a gate. With a key the services would ask that tracker too.
    for (const name of Object.keys(process.env)) if (/(?:KEY|TOKEN|SECRET|PASSWORD)$|^GITHUB_|^GITLAB_|_PROXY$/i.test(name)) vi.stubEnv(name, undefined);
    const before = process.cwd();
    process.chdir(this.root);
    this.#undo.push(() => { process.chdir(before); });
  }
}

/** One life of a process: what the test needs of it. */
export interface Life { load: () => number; stop: () => Promise<void> }

/** Starts what `main.ts` starts that can ask GitHub, in its order. */
export async function startServer(world: StartWorld, places?: number): Promise<Life & { report: () => GitHubStartReport; afterStart: () => GitHubLooks | null; answerDeacon: (message: unknown, reply: (answer: unknown) => void) => void }> {
  // PAN-7441: what `startNetworkBoot` does first. Automatic reads wait until the first pulse was answered.
  (await import('../../src/lib/network/first-answer.js')).holdForFirstAnswer('api.github.com');
  const { networkLoad } = await import('../../src/lib/network/network-call.js');
  const budget = await import('../../src/lib/github-quota/budget.js');
  const link = await import('../../src/lib/github-quota/budget-link.js');
  const stopBudget = link.startServerGitHubBudget({ isPeerDashboard: false, startedAt: Date.now(), ...(places === undefined ? {} : { enforced: true, places }) });
  budget.setGitHubBudgetDoor(world.watchDoor(budget.gitHubBudgetDoor()!, (await import('../../src/lib/call-site.js')).callSite));

  const { existsSync } = await import('node:fs');
  const { createOverdeckDatabase } = await import('../../scripts/create-overdeck-db.js');
  const { getOverdeckDatabasePath } = await import('../../src/lib/overdeck/paths.js');
  const isFirstLife = !existsSync(getOverdeckDatabasePath());
  if (isFirstLife) createOverdeckDatabase({ dbPath: getOverdeckDatabasePath() });
  await (await import('../../src/dashboard/server/services/tracker-config.js')).initTrackerConfigCache();
  await (await import('../../src/dashboard/server/event-store.js')).initEventStore();
  if (isFirstLife) await linkOldPullRequests(world);

  const stops: Array<() => unknown> = [];
  const { startKeptAnswers } = await import('../../src/dashboard/server/services/kept-answers-start.js');
  startKeptAnswers({ isPeerDashboard: false });
  world.serverStartedAt = Date.now();
  const { startGitHubQuotaServices } = await import('../../src/dashboard/server/services/github-quota-services.js');
  stops.push(startGitHubQuotaServices({ isPeerDashboard: false }));
  const { handleLocalState } = await import('../../src/dashboard/server/routes/github-state.js');
  // Asked by the Deacon, but answered as the server.
  world.localState = AsyncResource.bind((query: URLSearchParams) => handleLocalState({ params: {}, query }));
  const issues = await import('../../src/dashboard/server/services/issue-service-singleton.js');
  // The read model does this before the service starts (`read-model.ts`).
  const { noteTrackerIssues, watchTrackerIssues } = await import('../../src/dashboard/server/services/membership-tracker-trigger.js');
  const trackerRows = () => issues.getSharedIssueService().getCachedTrackerIssues();
  watchTrackerIssues(trackerRows());
  issues.getSharedIssueService().onIssuesChanged(() => { noteTrackerIssues(trackerRows()); });
  void issues.startSharedIssueService();
  stops.push(() => issues.getSharedIssueService().stop());

  const uat = await import('../../src/dashboard/server/services/uat-train.js');
  const { runAutoMergeSchedulerTick } = await import('../../src/dashboard/server/services/auto-merge-scheduler.js');
  const { runApprovalAtHeadRefreshTick } = await import('../../src/dashboard/server/services/approval-at-head-refresh.js');
  const { runRedMainTick } = await import('../../src/dashboard/server/services/red-main.js');
  const { runStrikeReviewTick } = await import('../../src/dashboard/server/services/strike-review.js');
  const { runBatchAutoPromoteTick } = await import('../../src/dashboard/server/services/batch-auto-promote.js');
  const started = uat.startUatTrainReconciler({ onTick: () => Promise.all([
    runAutoMergeSchedulerTick(), runApprovalAtHeadRefreshTick(), runRedMainTick(), runStrikeReviewTick(), runBatchAutoPromoteTick(() => true),
  ]) });
  if (!started) throw new Error('the UAT reconciler does not run in this process');
  stops.push(() => { uat.stopUatTrainReconciler(); });

  (await import('../../src/lib/workspaces/rebuild.js')).seedProjectsFromYaml();
  const sync = await import('../../src/dashboard/server/services/pull-request-sync-service.js');
  sync.startPullRequestSyncService();
  stops.push(() => { sync.stopPullRequestSyncService(); });
  void (await import('../../src/dashboard/server/services/delivery-timeline-builder.js')).startDeliveryTimelines(false);

  stops.push((await import('../../src/dashboard/server/services/project-details.js')).startProjectDetails({ isPeerDashboard: false }).stop);

  const refill = await import('../../src/dashboard/server/services/project-ci-refill-startup.js');
  refill.markEventStoreProjectionReady();
  const ciRefill = await refill.startProjectCiRefillAfterProjectionReady(15 * MINUTE);
  stops.push(() => { ciRefill?.stop(); });
  const merges = await import('../../src/dashboard/server/services/merge-queue-service.js');
  await merges.startMergeQueueTick();
  stops.push(() => { merges.stopMergeQueueTick(); });

  const { flushKeptAnswers } = await import('../../src/lib/kept-answers.js');
  const { closeOverdeckDatabase } = await import('../../src/lib/overdeck/infra.js');
  let written: GitHubStartReport | null = null;
  let afterStart: GitHubLooks | null = null;
  return {
    load: () => loadOf(networkLoad),
    report: () => written ?? link.serverStartReport()!,
    afterStart: () => afterStart,
    answerDeacon: AsyncResource.bind((message: unknown, reply: (answer: unknown) => void) => { link.answerDeaconBudget(link.serverGitHubBudget(), message, reply); }),
    stop: async () => {
      for (const stop of stops) await stop();
      world.localState = null;
      await flushKeptAnswers();
      await link.finishServerStart();
      written = link.serverStartReport();
      afterStart = link.serverGitHubBudget()?.looks(1) ?? null;
      stopBudget();
      closeOverdeckDatabase();
    },
  };
}

/** Starts what `deacon-main.ts` starts that can ask GitHub. The channel copies each message, as IPC does. */
export async function startDeacon(world: StartWorld, server: Awaited<ReturnType<typeof startServer>>): Promise<Life> {
  const { networkLoad } = await import('../../src/lib/network/network-call.js');
  const budget = await import('../../src/lib/github-quota/budget.js');
  const { startDeaconGitHubBudget } = await import('../../src/lib/github-quota/budget-link.js');
  let listener: (message: unknown) => void = () => undefined;
  startDeaconGitHubBudget({
    send: (message) => { server.answerDeacon(structuredClone(message), (answer) => { listener(structuredClone(answer)); }); },
    onMessage: (next) => { listener = next; },
  });
  budget.setGitHubBudgetDoor(world.watchDoor(budget.gitHubBudgetDoor()!, (await import('../../src/lib/call-site.js')).callSite));
  const { askServerForLooks, useLocalGitHubDoor } = await import('../../src/lib/github-quota/local-door-client.js');
  const closeLocalDoor = useLocalGitHubDoor('deacon');
  (await import('../../src/lib/github-quota/run-gh.js')).answerGhApiReadsInProcess();
  (await import('../../src/lib/cloister/pr-facts-preview.js')).setPullRequestLooks(askServerForLooks);
  const { startRemoteGitHubLocalState } = await import('../../src/lib/github-state/remote-local-state.js');
  const stopLocalState = startRemoteGitHubLocalState({ dashboardUrl: DASHBOARD, token: 'simulated' });
  const { flushKeptAnswers, KeptAnswers } = await import('../../src/lib/kept-answers.js');
  (await import('../../src/lib/cloister/closed-issue-reaper.js')).keepReapedIssues(new KeptAnswers('reaped-issues'));
  const deacon = await import('../../src/lib/cloister/deacon-lite.js');
  deacon.startDeaconLite();
  const { closeOverdeckDatabase } = await import('../../src/lib/overdeck/infra.js');
  return {
    load: () => loadOf(networkLoad),
    stop: async () => {
      deacon.stopDeaconLite();
      stopLocalState();
      await flushKeptAnswers();
      budget.setGitHubBudgetDoor(null);
      await closeLocalDoor();
      closeOverdeckDatabase();
    },
  };
}

function loadOf(networkLoad: (host: string) => { running: number; waiting: number }): number {
  const { running, waiting } = networkLoad('api.github.com');
  return running + waiting;
}

async function linkOldPullRequests(world: StartWorld): Promise<void> {
  const { createConversation } = await import('../../src/lib/overdeck/conversations.js');
  const { linkConversationPullRequest } = await import('../../src/lib/overdeck/conversation-pull-requests.js');
  createConversation({ name: 'linked', tmuxSession: 'conv-linked', cwd: join(world.repositories, 'r1'), projectKey: 'r1', workspaceId: null });
  for (const number of OLD_LINKED_PRS) {
    linkConversationPullRequest('linked', { host: 'github.com', repository: FIRST, number, url: `https://github.com/${FIRST}/pull/${number}` }, 'manual');
  }
}

/** `afterStart`: the looks after the first 5 minutes, null when it ended before. */
export interface MeasuredLife { report: GitHubStartReport; afterStart: GitHubLooks | null; received: ReceivedRequest[] }

/**
 * Server and Deacon run for 5 simulated minutes, then Overdeck is down for 10. `openTabs` runs in the server and returns its
 * undo. With `places` the limit acts, and a start has only so many.
 */
export async function runLife(world: StartWorld, openTabs: () => Promise<() => void> = async () => () => undefined, { minutes = 5, places }: { minutes?: number; places?: number } = {}): Promise<MeasuredLife> {
  const [one, two] = [new SimulatedProcess('server'), new SimulatedProcess('deacon')];
  await assertSeparateModules(one, two);
  const server = await runAs(one, () => startServer(world, places));
  const deacon = await runAs(two, () => startDeacon(world, server));
  const closeTabs = await runAs(one, openTabs);
  await world.pass(minutes * MINUTE, () => server.load() + deacon.load());
  closeTabs();
  await runAs(two, () => deacon.stop());
  await runAs(one, () => server.stop());
  // What still waits ends with its process. This also sets the clock back, so it is set again.
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now + DOWN_FOR);
  return { report: server.report(), afterStart: server.afterStart(), received: world.takeReceived() };
}

/** Everything a test needs around `runLife`: the faked clock, the world on disk, and the counter that both processes share. */
export async function openWorld(root: string, projects?: number): Promise<StartWorld> {
  for (const name of ['log', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const world = new StartWorld(root, projects);
  await world.build();
  const shared = world.wireCount(await vi.importActual('../../src/lib/network/wire-count.js'));
  vi.doMock('../../src/lib/network/wire-count.js', () => shared);
  const sampler = await vi.importActual<typeof import('../../src/lib/system-health/sampler.js')>('../../src/lib/system-health/sampler.js');
  vi.doMock('../../src/lib/system-health/sampler.js', () => ({ ...sampler, createSystemHealthSampler: world.healthSampler(sampler.createSystemHealthSampler) }));
  return world;
}

export async function closeWorld(world: StartWorld): Promise<void> {
  await world.close();
  vi.doUnmock('../../src/lib/network/wire-count.js');
  vi.doUnmock('../../src/lib/system-health/sampler.js');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(world.root, { recursive: true, force: true });
}
