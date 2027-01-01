/**
 * Keeps the runs of playbooks (PAN-8214): `playbook_runs` in `overdeck.db`. This is the only module that writes the table;
 * `playbooks-run.ts` decides what goes in.
 *
 * One row is one run. Every change names the revision that it saw, in one statement, so of two processes or two requests only one
 * can take the next step. That is why a step is written down before it starts.
 *
 * A row has the inputs and the evidence of its run, and which access asked for it, by the id of the token and never with the key. Once a run is
 * over, it goes as its delegations do, after `delegation_log.retention_days`.
 */
import { randomUUID } from 'node:crypto';

import type { PlaybookDecision, PlaybookQuestion, PlaybookRunState, PlaybookRunStep, PlaybookStop, PlaybookValue } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { delegationCutoff } from './log-ledger.js';
import type { QueueGrant } from './queue-admit.js';

/** Who asked, as the credential said. Nothing of it comes from a request. */
export interface PlaybookRequester {
  /** The access, to look it up again before each step; null for the operator. */
  readonly grant: QueueGrant | null;
  /** The agent or conversation; null for the operator. */
  readonly actorId: string | null;
}

export interface StoredStep extends PlaybookRunStep {
  /** The digest of the question that the operator said yes to. Another question needs another yes. */
  readonly approved: string | null;
  /** The process that starts it, as `pid:random`. */
  readonly startedBy: string | null;
}

export interface StoredRun {
  readonly id: string;
  readonly revision: number;
  readonly state: PlaybookRunState;
  /** The version in `playbook_revisions`. */
  readonly playbookKey: number;
  readonly issueId: string;
  readonly projectKey: string | null;
  readonly requester: PlaybookRequester;
  readonly inputs: Readonly<Record<string, PlaybookValue>>;
  /** The index of the step that counts now. */
  readonly position: number;
  readonly steps: readonly StoredStep[];
  readonly question: PlaybookQuestion | null;
  readonly decisions: readonly PlaybookDecision[];
  readonly stop: PlaybookStop | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

type Body = Omit<StoredRun, 'id' | 'revision' | 'state' | 'playbookKey' | 'issueId' | 'startedAtMs' | 'endedAtMs'>;
interface Row { id: string; revision: number; state: PlaybookRunState; playbook_key: number; issue_id: string; body: string; started_at: number; ended_at: number | null }

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `playbook_runs` (`id` text PRIMARY KEY NOT NULL, `revision` integer NOT NULL, `state` text NOT NULL, `playbook_key` integer NOT NULL, `issue_id` text NOT NULL, `actor_id` text, `same` text NOT NULL, `body` text NOT NULL, `started_at` integer NOT NULL, `ended_at` integer)',
  'CREATE INDEX IF NOT EXISTS `playbook_runs_state` ON `playbook_runs` (`state`)',
].join(';\n');

const OPEN = "state IN ('running', 'waiting')";
/** A run that is over for longer than the delegation log keeps anything is gone, whether or not something deleted it yet. */
const KEPT = '(ended_at IS NULL OR ended_at >= ?)';
const ready = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

const runOf = ({ id, revision, state, playbook_key: playbookKey, issue_id: issueId, body, started_at: startedAtMs, ended_at: endedAtMs }: Row): StoredRun =>
  ({ ...(JSON.parse(body) as Body), id, revision, state, playbookKey, issueId, startedAtMs, endedAtMs });

const bodyOf = ({ projectKey, requester, inputs, position, steps, question, decisions, stop }: Body): string =>
  JSON.stringify({ projectKey, requester, inputs, position, steps, question, decisions, stop } satisfies Body);

export type NewRun = Omit<StoredRun, 'id' | 'revision' | 'state' | 'startedAtMs' | 'endedAtMs'>;

/** Stores a new run, or finds the same one that is not over (`same` is the digest of the request). Null when this requester has `max` open ones. */
export function addRun(run: NewRun, same: string, max: number, now: number): { run: StoredRun; isNew: boolean } | null {
  const db = database();
  const { actorId } = run.requester;
  return db.transaction(() => {
    db.prepare(`DELETE FROM playbook_runs WHERE NOT ${OPEN} AND ended_at < ?`).run(delegationCutoff(now));
    const earlier = db.prepare(`SELECT * FROM playbook_runs WHERE same = ? AND ${OPEN} LIMIT 1`).get<Row>(same);
    if (earlier) return { run: runOf(earlier), isNew: false };
    if (db.prepare(`SELECT COUNT(*) AS n FROM playbook_runs WHERE actor_id IS ? AND ${OPEN}`).get<{ n: number }>(actorId)!.n >= max) return null;
    const id = `pbr_${randomUUID()}`;
    db.prepare("INSERT INTO playbook_runs (id, revision, state, playbook_key, issue_id, actor_id, same, body, started_at) VALUES (?, 1, 'running', ?, ?, ?, ?, ?, ?)")
      .run(id, run.playbookKey, run.issueId, actorId, same, bodyOf(run), now);
    return { run: getRun(id)!, isNew: true };
  })();
}

export function getRun(id: string): StoredRun | null {
  const row = database().prepare(`SELECT * FROM playbook_runs WHERE id = ? AND ${KEPT}`).get<Row>(id, delegationCutoff());
  return row ? runOf(row) : null;
}

/** The run with the change. Null when it is not as `run` says any more, and then nothing was written. */
export function changeRun(run: StoredRun, change: Partial<Omit<Body, 'projectKey' | 'requester' | 'inputs'>> & { state?: PlaybookRunState }, now: number): StoredRun | null {
  const next: StoredRun = { ...run, ...change };
  const endedAt = next.state === 'running' || next.state === 'waiting' ? null : now;
  const { changes } = database().prepare('UPDATE playbook_runs SET revision = revision + 1, state = ?, body = ?, ended_at = ? WHERE id = ? AND revision = ?').run(next.state, bodyOf(next), endedAt, run.id, run.revision);
  return changes === 0 ? null : { ...next, revision: run.revision + 1, endedAtMs: endedAt };
}

/** The ids of the runs that go on by themselves. */
export const runningRuns = (): string[] => database().prepare("SELECT id FROM playbook_runs WHERE state = 'running' ORDER BY started_at").all<{ id: string }>().map(({ id }) => id);

export interface RunFilter {
  /** Only what this agent or conversation asked for. */
  readonly actorId?: string;
  readonly issueId?: string;
  readonly limit: number;
}

/** Newest first. */
export function listRuns({ actorId, issueId, limit }: RunFilter): StoredRun[] {
  return database().prepare(`SELECT * FROM playbook_runs WHERE ${KEPT} AND (? IS NULL OR actor_id = ?) AND (? IS NULL OR issue_id = ?) ORDER BY started_at DESC, rowid DESC LIMIT ?`)
    .all<Row>(delegationCutoff(), actorId ?? null, actorId ?? null, issueId ?? null, issueId ?? null, limit).map(runOf);
}
