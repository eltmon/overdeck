/**
 * Reads the fleet policy as it is now (PAN-8209) and gives each version of it a number.
 *
 * Nothing is cached: each delegation reads the two files and the directory again, so an edit of a file or of a tag counts for
 * the next job without a restart, and never for one that has started. The project's file is the one in the
 * registered checkout. An agent's workspace has a copy, and that copy decides nothing.
 *
 * `fleet_policy_revisions` in `overdeck.db` (this is the only module that writes it) has one row for each version, by scope: a
 * project that has its own file, or the operator. The number goes up with every change of what the files say, so the policy of
 * another project does not move it. A row is written in one statement, and only a policy that could be read as a whole gets
 * one. `checked_at` says that it had no error with the directory of that time: the newest such row is the last valid
 * version. It is there to be looked at. No job is started with it while the files are wrong.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { fleetPolicyFile } from '../context-layers/layers.js';
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { blockersOf, type CompiledPolicy, compilePolicy, EVERY_TASK, type PolicyFile, type PolicyTarget } from './policy-compile.js';

export interface PolicyScope {
  /** Null for work without a project: only the operator's file counts. */
  readonly projectKey: string | null;
  readonly projectPath: string | null;
}

export interface LoadedPolicy extends CompiledPolicy {
  readonly scope: PolicyScope;
  /** Whose versions count: those of the project only while it has a file. */
  readonly history: PolicyScope;
  /** 0 when there is no file. Null while an error concerns every delegation. */
  readonly revision: number | null;
  /** Whether the tags and agents in it were compared with the directory. */
  readonly checked: boolean;
}

export interface PolicyVersion {
  readonly revision: number;
  readonly checkedAt: string;
  readonly policy: Pick<CompiledPolicy, 'routes' | 'rules'>;
}

export const OPERATOR_SCOPE: PolicyScope = { projectKey: null, projectPath: null };

export function scopeOfProject(projectKey: string | null): PolicyScope {
  const project = projectKey === null ? null : getProjectSync(projectKey);
  return project ? { projectKey, projectPath: project.path } : OPERATOR_SCOPE;
}

export function scopeOfIssue(issueId: string | null): PolicyScope {
  const project = issueId === null ? null : resolveProjectFromIssueSync(issueId);
  return project ? { projectKey: project.projectKey, projectPath: project.projectPath } : OPERATOR_SCOPE;
}

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `fleet_policy_revisions` (`revision` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `scope` text NOT NULL, `digest` text NOT NULL, `policy` text NOT NULL, `created_at` integer NOT NULL, `checked_at` integer)',
  'CREATE INDEX IF NOT EXISTS `fleet_policy_revisions_scope` ON `fleet_policy_revisions` (`scope`, `revision`)',
].join(';\n');

const ready = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

const OPERATOR_KEY = 'operator';
const keyOf = (projectKey: string | null): string => (projectKey === null ? OPERATOR_KEY : `project:${projectKey}`);

/** The number of this version: the one it has, or the next one. */
function publish(scope: string, { routes, rules }: CompiledPolicy, valid: boolean): number {
  const db = database();
  const policy = JSON.stringify({ routes, rules });
  const digest = createHash('sha256').update(policy).digest('hex');
  return db.transaction((): number => {
    const now = Date.now();
    const newest = db.prepare('SELECT revision, digest, checked_at FROM fleet_policy_revisions WHERE scope = ? ORDER BY revision DESC LIMIT 1').get<{ revision: number; digest: string; checked_at: number | null }>(scope);
    if (newest?.digest === digest) {
      if (valid && newest.checked_at === null) db.prepare('UPDATE fleet_policy_revisions SET checked_at = ? WHERE revision = ?').run(now, newest.revision);
      return newest.revision;
    }
    return Number(db.prepare('INSERT INTO fleet_policy_revisions (scope, digest, policy, created_at, checked_at) VALUES (?, ?, ?, ?, ?)').run(scope, digest, policy, now, valid ? now : null).lastInsertRowid);
  })();
}

async function read(file: string): Promise<PolicyFile | null> {
  try {
    return { file, text: await readFile(file, 'utf8') };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { file, text: null };
  }
}

/**
 * `directory` is read only when there is a file to compare with it. A job that nobody matches (`matched` false) uses no route but
 * `*`, so its tags and agents are compared only when there is that route. Then they must be: a name that fits nobody would
 * otherwise forbid nothing, and nobody would notice.
 */
export async function loadPolicy(scope: PolicyScope, directory: () => Promise<readonly PolicyTarget[]>, matched = true): Promise<LoadedPolicy> {
  const [operator, project] = await Promise.all([read(fleetPolicyFile(null)), scope.projectPath === null ? null : read(fleetPolicyFile(scope.projectPath))]);
  if (operator === null && project === null) return { ...compilePolicy({ operator, project }, null), scope, history: OPERATOR_SCOPE, revision: 0, checked: true };
  const unchecked = matched ? null : compilePolicy({ operator, project }, null);
  const checked = unchecked === null || unchecked.routes.some(({ task }) => task === EVERY_TASK);
  const compiled = checked ? compilePolicy({ operator, project }, await directory()) : unchecked;
  const valid = checked && !compiled.problems.some(({ severity }) => severity === 'error');
  const whole = blockersOf(compiled.problems, undefined).length === 0;
  const history = project ? scope : OPERATOR_SCOPE;
  return { ...compiled, scope, history, revision: whole ? publish(keyOf(history.projectKey), compiled, valid) : null, checked };
}

/** The newest version of a scope that had no error. Its own file can be gone or wrong by now. */
export function lastValidPolicy({ projectKey }: PolicyScope): PolicyVersion | null {
  const newest = (key: string) => database().prepare('SELECT revision, policy, checked_at FROM fleet_policy_revisions WHERE scope = ? AND checked_at IS NOT NULL ORDER BY revision DESC LIMIT 1')
    .get<{ revision: number; policy: string; checked_at: number }>(key);
  const row = (projectKey === null ? undefined : newest(keyOf(projectKey))) ?? newest(OPERATOR_KEY);
  return row ? { revision: row.revision, checkedAt: new Date(row.checked_at).toISOString(), policy: JSON.parse(row.policy) as PolicyVersion['policy'] } : null;
}
