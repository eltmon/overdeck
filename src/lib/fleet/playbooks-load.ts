/**
 * Reads the playbooks (PAN-8214) as they are now, and gives each version of one a number.
 *
 * Three places hold them: `playbooks/` beside the operator's context, the same folder of a registered project, and `playbooks/`
 * of a skill pack that is on for the operator or the project. Nothing is cached, so an edit counts for the next run without a
 * restart. The project's folder is the one in the registered checkout; a copy in the workspace of an agent decides nothing. A
 * pack is read at the commit that the operator trusted, and its file must be a plain file inside the pack.
 *
 * `playbook_revisions` in `overdeck.db` (this is the only module that writes it) has one row for each version that could run.
 * It belongs to where the playbook lives, so a change in another project moves no number. The row keeps the whole definition
 * and its origin and is never changed: a run refers to it, and an edit of the file afterwards cannot change what the run does.
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { PlaybookDefinition, PlaybookOrigin } from '@overdeck/contracts';

import { fleetPlaybooksDir } from '../context-layers/layers.js';
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { playbookDigest, type PlaybookSource } from './playbooks-parse.js';
import { type CheckedPlaybook, type PlaybookCheck, type PlaybookTarget, validatePlaybooks, writesIn } from './playbooks-validate.js';
import type { PolicyTarget } from './policy-compile.js';
import { type LoadedPolicy, loadPolicy, type PolicyScope } from './policy-load.js';

const FILES_MAX = 100;
const isPlaybookFile = (name: string): boolean => /\.ya?ml$/i.test(name) && !name.startsWith('.');

export interface PlaybookRevision {
  /** Names this version among all: what a run and the delegation log keep. */
  readonly key: number;
  /** From 1, counted for each playbook. */
  readonly revision: number;
  readonly definition: PlaybookDefinition;
  readonly origin: PlaybookOrigin;
}

export interface LoadedPlaybook extends CheckedPlaybook {
  /** Null for one that cannot run. */
  readonly version: PlaybookRevision | null;
}

export interface LoadedPlaybooks extends Omit<PlaybookCheck, 'playbooks'> {
  readonly scope: PolicyScope;
  readonly playbooks: readonly LoadedPlaybook[];
  /** The policy that they were checked with; null when there is no playbook. */
  readonly policy: LoadedPolicy | null;
}

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `playbook_revisions` (`key` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `home` text NOT NULL, `playbook` text NOT NULL, `revision` integer NOT NULL, `digest` text NOT NULL, `definition` text NOT NULL, `origin` text NOT NULL, `created_at` integer NOT NULL, UNIQUE (`home`, `playbook`, `revision`))',
  "CREATE TRIGGER IF NOT EXISTS `playbook_revisions_no_update` BEFORE UPDATE ON `playbook_revisions` BEGIN SELECT RAISE(ABORT, 'playbook_revisions is append-only'); END",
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

interface RevisionRow { key: number; revision: number; digest: string; definition: string; origin: string }

const revisionOf = ({ key, revision, definition, origin }: RevisionRow): PlaybookRevision =>
  ({ key, revision, definition: JSON.parse(definition) as PlaybookDefinition, origin: JSON.parse(origin) as PlaybookOrigin });

const homeOf = ({ kind, projectKey, pack }: PlaybookOrigin): string => (kind === 'pack' ? `pack:${pack!.id}` : kind === 'project' ? `project:${projectKey}` : 'operator');

/** The number of this version: the one it has, or the next one. Another commit of a pack is another version. */
function publish({ id, definition, origin }: CheckedPlaybook, now: number): PlaybookRevision {
  const db = database();
  const home = homeOf(origin);
  const digest = playbookDigest(definition);
  const from = JSON.stringify(origin);
  return db.transaction((): PlaybookRevision => {
    const newest = db.prepare('SELECT * FROM playbook_revisions WHERE home = ? AND playbook = ? ORDER BY revision DESC LIMIT 1').get<RevisionRow>(home, id);
    if (newest && newest.digest === digest && newest.origin === from) return revisionOf(newest);
    const revision = (newest?.revision ?? 0) + 1;
    const { lastInsertRowid } = db.prepare('INSERT INTO playbook_revisions (home, playbook, revision, digest, definition, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(home, id, revision, digest, JSON.stringify(definition), from, now);
    return { key: Number(lastInsertRowid), revision, definition, origin };
  })();
}

/** A version that was kept, whatever its file says now. */
export function playbookRevision(key: number): PlaybookRevision | null {
  const row = database().prepare('SELECT * FROM playbook_revisions WHERE key = ?').get<RevisionRow>(key);
  return row ? revisionOf(row) : null;
}

/** `strict`: somebody else wrote the folder, so a link in it is not followed to a file outside. */
async function readFolder(folder: string, strict: boolean, originOf: (file: string) => PlaybookOrigin): Promise<PlaybookSource[]> {
  const isFolder = !strict || await lstat(folder).then((stats) => stats.isDirectory(), () => false);
  const names = isFolder ? (await readdir(folder).catch(() => [])).filter(isPlaybookFile).sort().slice(0, FILES_MAX) : [];
  return Promise.all(names.map(async (name): Promise<PlaybookSource> => {
    const file = join(folder, name);
    const readable = !strict || await lstat(file).then((stats) => stats.isFile(), () => false);
    return { origin: originOf(file), text: readable ? await readFile(file, 'utf8').catch(() => null) : null };
  }));
}

async function readPacks(projectKey: string | null): Promise<PlaybookSource[]> {
  const [{ listPacks, packExtractDir }, { KNOWN_PACKS }, { loadSkillOverrideLayers }, { resolvePackToggle }] = await Promise.all([
    import('../skill-packs/sources.js'), import('../skill-packs/adapters.js'), import('../skill-overrides/store.js'), import('../skill-overrides/resolve.js'),
  ]);
  // The commit of an npm pack is the text of one project's packages, which are confirmed for their skills only.
  const packs = (await listPacks()).filter(({ adapter }) => adapter !== 'npm-packages');
  if (packs.length === 0) return [];
  const layers = await loadSkillOverrideLayers(projectKey === null ? {} : { projectKey });
  const on = packs.filter(({ id }) => resolvePackToggle(id, layers).enabled);
  return (await Promise.all(on.map(({ id, url, commit }) =>
    readFolder(join(packExtractDir(id, commit), KNOWN_PACKS[id]?.pluginRoot ?? '', 'playbooks'), true, (file) => ({ kind: 'pack', file, projectKey: null, pack: { id, url, commit } }))))).flat();
}

/** Every file that counts for work of this scope. */
export async function readPlaybooks({ projectKey, projectPath }: PolicyScope): Promise<PlaybookSource[]> {
  const [operator, project, packs] = await Promise.all([
    readFolder(fleetPlaybooksDir(null), false, (file) => ({ kind: 'operator', file, projectKey: null, pack: null })),
    projectPath === null ? [] : readFolder(fleetPlaybooksDir(projectPath), true, (file) => ({ kind: 'project', file, projectKey, pack: null })),
    readPacks(projectKey),
  ]);
  return [...operator, ...project, ...packs];
}

export interface PlaybookLook {
  /** Every agent that there is, to check the policy. */
  readonly everyone: () => Promise<readonly PolicyTarget[]>;
  /** The agents as whoever asks sees them. */
  readonly visible: (everyone: readonly PolicyTarget[]) => readonly PlaybookTarget[] | Promise<readonly PlaybookTarget[]>;
}

/** The playbooks of a scope, checked with one look at the agents and the policy. Nobody is asked when there is no file. */
export async function loadPlaybooks(scope: PolicyScope, { everyone, visible }: PlaybookLook, now: number = Date.now()): Promise<LoadedPlaybooks> {
  const sources = await readPlaybooks(scope);
  if (sources.length === 0) return { scope, playbooks: [], problems: [], policy: null };
  const all = await everyone();
  const [targets, policy] = await Promise.all([visible(all), loadPolicy(scope, async () => all)]);
  const { playbooks, problems } = validatePlaybooks(sources, { targets, writes: writesIn(all), policy });
  return { scope, problems, policy, playbooks: playbooks.map((playbook) => ({ ...playbook, version: playbook.valid ? publish(playbook, now) : null })) };
}
