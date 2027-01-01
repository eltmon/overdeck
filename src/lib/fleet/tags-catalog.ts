/**
 * Curated capability tags for everything that can be given work (PAN-8207), in `overdeck.db`
 * (`capability_targets`, `capability_values`, `capability_history`). This is the only module that writes them.
 *
 * The catalog says what a target is good for. It grants nothing: whether a caller may see a target, may
 * give it work, and can reach it are facts the caller of `list` brings along, and no tag changes them.
 *
 * A target has the id it has elsewhere, after its host: `<environment id>/role:<role>`, `<environment id>/mb_…`
 * (the id of the PAN-8186 bot record) or `a2a/<id>` of a registered external agent. A name is never an id, so
 * a rename keeps the tags.
 *
 * Each origin has its own values. The operator edits the operator's, an import (`tags-import.ts`) replaces the
 * registry's, and the card of an external agent can only bring a description, because nobody checked what
 * the agent says about itself. Every change is one transaction with one line of history, which two
 * triggers keep from being changed or deleted. Values that are already so change nothing.
 *
 * `write:<vendor>` says who owns the write access to a vendor. `owner-assign.ts` (PAN-8213) derives it, and the caller of `list` brings
 * it along. Nobody can type or import it, and one that got into the table in another way is left out.
 */
import type { DelegationTarget, TargetChange, TargetOrigin, TargetReachability, TargetTag, TargetValues } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { findSecretMatches } from '../secret-redaction.js';

export const TAG_MAX_LENGTH = 64;
export const TAGS_PER_TARGET = 32;
export const TARGET_DESCRIPTION_MAX = 500;
const HISTORY_MAX = 100;

export type TagErrorCode = 'invalid-tag' | 'reserved-tag' | 'tag-collision' | 'too-many-tags' | 'invalid-description' | 'not-allowed' | 'stale-revision';

/** A refusal whose text is safe to show. It never repeats a value that looks like a credential. */
export class TagError extends Error {
  constructor(readonly code: TagErrorCode, message: string, /** For `stale-revision`: the revision the target has now. */ readonly revision?: number) {
    super(message);
    this.name = 'TagError';
  }
}

/** A target as its own record describes it now. */
export interface TargetCandidate extends Pick<DelegationTarget, 'id' | 'kind' | 'hostId' | 'hostLabel' | 'name'> {
  /** `<kind>:<id>` of the principal it belongs to. */
  ownerId: string;
  /** Other names that a registry can use for it, in lower case. */
  aliases: readonly string[];
  /** From the role table or the bot's profile. */
  description: string | null;
  reachability: TargetReachability;
  /** Why it takes no work now, although it can perhaps be reached. */
  closed: string | null;
}

/** What one caller may do with one target. */
export type TargetAccess = { readonly visible: false } | { readonly visible: true; /** Why the caller may not give it work; null when they may. */ readonly denied: string | null };

export interface TagEditor {
  id: string;
  label: string;
  /** The right `administer` of the operator's own sign-in. */
  administers: boolean;
}

export type TagAuthor = TargetChange['author'];

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `capability_targets` (`target_id` text PRIMARY KEY NOT NULL, `revision` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `capability_values` (`target_id` text NOT NULL, `origin` text NOT NULL, `tags` text NOT NULL, `description` text, PRIMARY KEY (`target_id`, `origin`))',
  'CREATE TABLE IF NOT EXISTS `capability_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `at` integer NOT NULL, `target_id` text NOT NULL, `revision` integer NOT NULL, `origin` text NOT NULL, `author` text NOT NULL, `before` text NOT NULL, `after` text NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `capability_history_target` ON `capability_history` (`target_id`, `seq`)',
  "CREATE TRIGGER IF NOT EXISTS `capability_history_no_update` BEFORE UPDATE ON `capability_history` BEGIN SELECT RAISE(ABORT, 'capability_history is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS `capability_history_no_delete` BEFORE DELETE ON `capability_history` BEGIN SELECT RAISE(ABORT, 'capability_history is append-only'); END",
].join(';\n');

const ready = new WeakSet<SqliteDatabase>();

/** The database with these tables. `tags-import.ts` uses it to write in the same transaction. */
export function catalogDatabase(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

const NAME = '[a-z0-9][a-z0-9.+#-]*';
const TAG = new RegExp(`^${NAME}(?::${NAME})?$`);
const PLAIN_WORDS = /^[a-z:-]+$/;

/** `Mobile QA` → `mobile-qa`; `Lang : C++` → `lang:c++`. Null when it is no tag. */
export function normalizeTag(raw: string): string | null {
  const tag = raw.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, '-').replace(/-*:-*/g, ':').replace(/^-|-$/g, '');
  return tag.length <= TAG_MAX_LENGTH && TAG.test(tag) ? tag : null;
}

/** The tags of one origin, normalized and sorted, or the reason why they cannot be kept. */
export function parseTags(raw: readonly unknown[]): string[] {
  if (raw.length > TAGS_PER_TARGET) throw new TagError('too-many-tags', `A target has at most ${TAGS_PER_TARGET} tags.`);
  const spelled = new Map<string, string>();
  for (const text of raw) {
    const tag = typeof text === 'string' ? normalizeTag(text) : null;
    if (tag === null || (!PLAIN_WORDS.test(tag) && findSecretMatches(String(text)).length > 0)) {
      throw new TagError('invalid-tag', `A tag has letters a to z, digits and . + # -, at most ${TAG_MAX_LENGTH} characters, and at most one colon, for example mobile-qa or lang:c++.`);
    }
    if (WRITE_TAG.test(tag)) throw new TagError('reserved-tag', `${tag} is reserved: who may write at a vendor is assigned, not tagged.`);
    if (spelled.has(tag)) throw new TagError('tag-collision', `${tag} is there twice${spelled.get(tag) === text ? '' : ', in two spellings'}. Keep one.`);
    spelled.set(tag, text as string);
  }
  return [...spelled.keys()].sort();
}

/** On one line, and without what can move the text of a terminal. */
export function parseDescription(raw: unknown): string | null {
  if (raw === null) return null;
  const text = typeof raw === 'string' ? raw.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim() : null;
  if (text === null || text.length > TARGET_DESCRIPTION_MAX) throw new TagError('invalid-description', `A description is text of at most ${TARGET_DESCRIPTION_MAX} characters.`);
  if (findSecretMatches(text).length > 0) throw new TagError('invalid-description', 'The description looks like it holds a credential.');
  return text === '' ? null : text;
}

export const NOTHING: TargetValues = { tags: [], description: null };

export const sameValues = (a: TargetValues, b: TargetValues): boolean => JSON.stringify([a.tags, a.description]) === JSON.stringify([b.tags, b.description]);

/** What `origin` says about a target now. */
export function valuesOf(db: SqliteDatabase, targetId: string, origin: TargetOrigin): TargetValues {
  const row = db.prepare('SELECT tags, description FROM capability_values WHERE target_id = ? AND origin = ?').get<{ tags: string; description: string | null }>(targetId, origin);
  return row ? { tags: JSON.parse(row.tags) as string[], description: row.description } : NOTHING;
}

function revisionOf(db: SqliteDatabase, targetId: string): number {
  return db.prepare('SELECT revision FROM capability_targets WHERE target_id = ?').get<{ revision: number }>(targetId)?.revision ?? 0;
}

/** Replaces the values of one origin, inside the caller's transaction. False when they are so already. */
export function writeValues(db: SqliteDatabase, targetId: string, origin: TargetOrigin, after: TargetValues, author: TagAuthor, nowMs: number): boolean {
  const before = valuesOf(db, targetId, origin);
  if (sameValues(before, after)) return false;
  const revision = revisionOf(db, targetId) + 1;
  db.prepare('INSERT INTO capability_targets (target_id, revision) VALUES (?, ?) ON CONFLICT (target_id) DO UPDATE SET revision = excluded.revision').run(targetId, revision);
  if (after.tags.length === 0 && after.description === null) db.prepare('DELETE FROM capability_values WHERE target_id = ? AND origin = ?').run(targetId, origin);
  else {
    db.prepare('INSERT INTO capability_values (target_id, origin, tags, description) VALUES (?, ?, ?, ?) ON CONFLICT (target_id, origin) DO UPDATE SET tags = excluded.tags, description = excluded.description')
      .run(targetId, origin, JSON.stringify(after.tags), after.description);
  }
  db.prepare('INSERT INTO capability_history (at, target_id, revision, origin, author, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(nowMs, targetId, revision, origin, JSON.stringify(author), JSON.stringify(before), JSON.stringify(after));
  return true;
}

/** Changes with every change of any target, so a preview can say what it was made from. */
export function catalogVersion(db: SqliteDatabase = catalogDatabase()): number {
  return db.prepare('SELECT COALESCE(MAX(seq), 0) AS version FROM capability_history').get<{ version: number }>()!.version;
}

export function requireEditor(editor: TagEditor | null): asserts editor is TagEditor {
  if (!editor?.administers) throw new TagError('not-allowed', 'Only the operator can do this, from their own sign-in.');
}

/** The operator's own tags and description of a target. A field that is left out stays. Answers the new revision. */
function edit(editor: TagEditor, target: Pick<TargetCandidate, 'id' | 'ownerId'>, revision: number, changes: { tags?: readonly unknown[]; description?: unknown }, nowMs: number = Date.now()): number {
  requireEditor(editor);
  if (target.ownerId !== `operator:${editor.id}`) throw new TagError('not-allowed', 'Only the owner of this target can change its tags.');
  const tags = changes.tags === undefined ? undefined : parseTags(changes.tags);
  const description = changes.description === undefined ? undefined : parseDescription(changes.description);
  const db = catalogDatabase();
  return db.transaction((): number => {
    const now = revisionOf(db, target.id);
    if (now !== revision) throw new TagError('stale-revision', 'Somebody changed this target since you opened it. Look at it again, then save.', now);
    const kept = valuesOf(db, target.id, 'operator');
    writeValues(db, target.id, 'operator', { tags: tags ?? kept.tags, description: description === undefined ? kept.description : description }, { kind: 'operator', id: editor.id, label: editor.label }, nowMs);
    return revisionOf(db, target.id);
  })();
}

/** Keeps what an external agent says about itself, as a description. It never becomes a tag. */
function seedFromCard(agentId: string, text: unknown, nowMs: number = Date.now()): void {
  let description: string | null;
  try {
    description = parseDescription(typeof text === 'string' ? text.slice(0, TARGET_DESCRIPTION_MAX) : null);
  } catch {
    description = null;
  }
  const db = catalogDatabase();
  db.transaction(() => writeValues(db, `a2a/${agentId}`, 'card', { tags: [], description }, { kind: 'agent', id: agentId, label: agentId }, nowMs))();
}

/** The first of these that says something describes the target. */
const DESCRIBED_BY = ['operator', 'registry', 'profile', 'card'] as const;
const TAGGED_BY = ['operator', 'registry'] as const;
const WRITE_TAG = /^write(?::|$)/;
const NOT_REACHABLE: Readonly<Record<Exclude<TargetReachability, 'reachable'>, string>> = {
  connecting: 'Overdeck is still connecting to its computer.',
  unreachable: 'It cannot be reached now.',
  'not-linked': 'Its computer is not linked to this one.',
};

/** What the caller may see, by name and then id. A target that they may not see leaves no trace. `assigned` has the tags `write:<vendor>` by target. */
function list(candidates: readonly TargetCandidate[], accessOf: (candidate: TargetCandidate) => TargetAccess, assigned: ReadonlyMap<string, readonly string[]>): DelegationTarget[] {
  const db = catalogDatabase();
  return candidates.flatMap((candidate): DelegationTarget[] => {
    const access = accessOf(candidate);
    if (!access.visible) return [];
    const { id, kind, hostId, hostLabel, name, reachability, closed } = candidate;
    const said = Object.fromEntries(DESCRIBED_BY.map((origin) => [origin, origin === 'profile' ? { tags: [], description: candidate.description } : valuesOf(db, id, origin)])) as Record<(typeof DESCRIBED_BY)[number], TargetValues>;
    const describedBy = DESCRIBED_BY.find((origin) => said[origin].description !== null) ?? null;
    const curated = [...new Set(TAGGED_BY.flatMap((origin) => said[origin].tags))].filter((tag) => !WRITE_TAG.test(tag))
      .map((tag): TargetTag => ({ tag, origins: TAGGED_BY.filter((origin) => said[origin].tags.includes(tag)) }));
    const tags = [...curated, ...(assigned.get(id) ?? []).map((tag): TargetTag => ({ tag, origins: ['assignment'] }))].sort((a, b) => (a.tag < b.tag ? -1 : 1));
    const unavailable = access.denied ?? closed ?? (reachability === 'reachable' ? null : NOT_REACHABLE[reachability]);
    return [{
      id, kind, hostId, hostLabel, name, tags, reachability, unavailable,
      description: describedBy === null ? null : said[describedBy].description,
      descriptionOrigin: describedBy,
      revision: revisionOf(db, id),
      grant: access.denied === null ? 'granted' : 'not-granted',
      selectable: unavailable === null,
    }];
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Newest first. It names authors, so it is for the operator only. */
function history(targetId: string): TargetChange[] {
  return catalogDatabase().prepare('SELECT * FROM capability_history WHERE target_id = ? ORDER BY seq DESC LIMIT ?')
    .all<{ at: number; revision: number; origin: TargetOrigin; author: string; before: string; after: string }>(targetId, HISTORY_MAX)
    .map(({ at, revision, origin, author, before, after }) => ({
      at: new Date(at).toISOString(), revision, origin,
      author: JSON.parse(author) as TagAuthor, before: JSON.parse(before) as TargetValues, after: JSON.parse(after) as TargetValues,
    }));
}

export const catalogTags = { edit, seedFromCard, list, history };
