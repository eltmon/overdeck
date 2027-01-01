/**
 * Capability tags from a registry that the operator approved (PAN-8207): one JSON file at one address,
 *
 *     { "agents": [{ "name": "Phone QA", "description": "…", "capabilities": ["mobile-qa"] }] }
 *
 * An import replaces what the registry said before (`capability_values` of origin `registry`) and touches
 * nothing else: the operator's own tags stay, no target is created, and nobody gets a grant. The operator
 * sees a preview, and approves the address with the import that follows. After that the file is read
 * again each hour, with the validators of the last answer, and less often while it fails.
 *
 * A name must fit exactly one known target. A row that does not fit, or that is not valid, is put aside with
 * its reason, and what was imported for its target before stays. A file that cannot be read or is no registry changes
 * nothing at all. The approved address and the state of the last look are in `capability_registry`.
 *
 * Whatever goes wrong in a look, the next one waits longer. **Look now** never makes that wait longer than it was.
 *
 * All changes of one import are one transaction. It first checks that the registry is still the approved
 * one and, after a preview, that the file and the catalog are as they were shown.
 */
import { createHash } from 'node:crypto';

import type { RegistryChange, RegistryIssue, RegistryPreview, RegistryView, TargetValues } from '@overdeck/contracts';

import { hostReach } from '../config-yaml/gateways.js';
import type { SqliteDatabase } from '../database/driver.js';
import { networkCall, NetworkPausedError } from '../network/network-call.js';
import { hostOf } from '../network/outbound.js';
import { catalogDatabase, catalogVersion, NOTHING, parseDescription, parseTags, requireEditor, sameValues, type TagAuthor, type TagEditor, TagError, type TargetCandidate, valuesOf, writeValues } from './tags-catalog.js';

export const REGISTRY_MAX_BYTES = 1024 * 1024;
export const REGISTRY_MAX_ROWS = 500;
const NAME_MAX = 200;
export const REGISTRY_TIMEOUT_MS = 15_000;
export const REGISTRY_REFRESH_MS = 60 * 60_000;
export const REGISTRY_RETRY_MS = 5 * 60_000;
export const REGISTRY_RETRY_MAX_MS = 24 * 60 * 60_000;
const TICK_MS = 60_000;

export type RegistryErrorCode = 'bad-address' | 'unreachable' | 'timeout' | 'redirected' | 'http-error' | 'too-large' | 'invalid-document' | 'registry-changed' | 'stale-revision' | 'no-registry' | 'import-failed';

/** Its text is made here. It never repeats what the other side sent. */
export class RegistryError extends Error {
  constructor(readonly code: RegistryErrorCode, message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface ImportDeps {
  candidates: () => Promise<readonly TargetCandidate[]>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

interface RegistryRow {
  url: string;
  approved_at: number;
  etag: string | null;
  last_modified: string | null;
  revision: number;
  imported_at: number;
  checked_at: number;
  next_check_at: number;
  failures: number;
  problem: string | null;
  issues: string;
  /** Target id → the name the registry used for it, so that a rename here does not lose its tags. */
  names: string;
}

interface Document {
  rows: readonly unknown[];
  digest: string;
  etag: string | null;
  lastModified: string | null;
}

const CREATE = 'CREATE TABLE IF NOT EXISTS `capability_registry` (`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1), `url` text NOT NULL, `approved_at` integer NOT NULL, `etag` text, `last_modified` text, `revision` integer NOT NULL, `imported_at` integer NOT NULL, `checked_at` integer NOT NULL, `next_check_at` integer NOT NULL, `failures` integer NOT NULL, `problem` text, `issues` text NOT NULL, `names` text NOT NULL)';
const ready = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = catalogDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

const registryRow = (db: SqliteDatabase): RegistryRow | undefined => db.prepare('SELECT * FROM capability_registry').get<RegistryRow>();
const iso = (ms: number): string => new Date(ms).toISOString();

/** The one spelling of an address that can be a registry. */
function registryAddress(raw: unknown): string {
  const refuse = (message: string): never => { throw new RegistryError('bad-address', message); };
  if (typeof raw !== 'string' || !URL.canParse(raw.trim())) return refuse('Give the full address of the registry file, for example https://example.com/agents.json.');
  const url = new URL(raw.trim());
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return refuse('The address must start with https://.');
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return refuse('The address must not hold a user name, a password, a query or a fragment.');
  const reach = hostReach(url.hostname);
  if (reach === 'refused') return refuse('The address must not be a link-local or unspecified one.');
  if (reach === 'public' && url.protocol === 'http:') return refuse('The address must use https://. http:// is only for this computer and the local network.');
  return url.href;
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop cancels the body.
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > REGISTRY_MAX_BYTES) throw new RegistryError('too-large', 'The registry is larger than 1 MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function rowsOf(text: string): readonly unknown[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch { /* refused below */ }
  const rows = (json as { agents?: unknown } | null | undefined)?.agents;
  if (!Array.isArray(rows)) throw new RegistryError('invalid-document', 'The file is no registry: it must be a JSON object with a list "agents".');
  if (rows.length > REGISTRY_MAX_ROWS) throw new RegistryError('invalid-document', `The registry has more than ${REGISTRY_MAX_ROWS} agents.`);
  return rows;
}

/** The file, or null when it is as `known` says. Background looks spare a slow network and wait their turn. */
async function read(url: string, known: Pick<RegistryRow, 'etag' | 'last_modified'> | null, lane: 'foreground' | 'background', deps: ImportDeps): Promise<Document | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS);
  const headers = {
    accept: 'application/json',
    ...(known?.etag ? { 'if-none-match': known.etag } : {}),
    ...(known?.last_modified ? { 'if-modified-since': known.last_modified } : {}),
  };
  try {
    return await networkCall({ host: hostOf(url), lane, signal: controller.signal }, async () => {
      const response = await (deps.fetchImpl ?? fetch)(url, { headers, redirect: 'manual', signal: controller.signal });
      const { status } = response;
      if (status === 200) {
        const text = await readLimited(response);
        return { rows: rowsOf(text), digest: createHash('sha256').update(text).digest('hex'), etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified') };
      }
      await response.body?.cancel();
      if (status === 304 && known !== null) return null;
      if (status >= 300 && status < 400) throw new RegistryError('redirected', 'The registry answered with a redirect, which Overdeck does not follow. Give the final address.');
      throw new RegistryError('http-error', `The registry answered HTTP ${status}.`);
    });
  } catch (error) {
    if (error instanceof RegistryError || (lane === 'background' && error instanceof NetworkPausedError)) throw error;
    throw controller.signal.aborted ? new RegistryError('timeout', 'The registry did not answer in time.') : new RegistryError('unreachable', 'The registry could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}

const nameKey = (text: string): string => text.normalize('NFKC').trim().toLowerCase();

interface Plan {
  changes: RegistryChange[];
  issues: RegistryIssue[];
  names: Record<string, string>;
}

/** What the rows change, compared with what the registry said before. `before` is null for another registry than the last. */
function plan(db: SqliteDatabase, rows: readonly unknown[], candidates: readonly TargetCandidate[], before: Pick<RegistryRow, 'names'> | null): Plan {
  const issues: RegistryIssue[] = [];
  const oldNames = before === null ? {} : JSON.parse(before.names) as Record<string, string>;
  const wanted = new Map<string, { values: TargetValues; key: string }>();
  const held = new Set<string>();
  const byKey = new Map<string, Array<Record<string, unknown> & { name: string }>>();
  let nameless = false;

  for (const row of rows) {
    const name = (row as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || name.trim() === '' || name.length > NAME_MAX) {
      nameless = true;
      issues.push({ code: 'invalid-row', name: null, message: `A row has no usable name (text of at most ${NAME_MAX} characters).` });
      continue;
    }
    const key = nameKey(name);
    byKey.set(key, [...(byKey.get(key) ?? []), row as Record<string, unknown> & { name: string }]);
  }

  const claims = new Map<string, string[]>();
  const fits = new Map<string, TargetCandidate[]>();
  for (const key of byKey.keys()) {
    const byId = candidates.filter(({ id }) => id.toLowerCase() === key);
    const found = byId.length > 0 ? byId : candidates.filter(({ name, aliases }) => nameKey(name) === key || aliases.includes(key));
    fits.set(key, found);
    for (const { id } of found) claims.set(id, [...(claims.get(id) ?? []), key]);
  }

  for (const [key, group] of byKey) {
    const { name, description = null, capabilities } = group[0]!;
    const found = fits.get(key)!;
    const aside = (code: RegistryIssue['code'], message: string): void => {
      issues.push({ code, name, message });
      for (const { id } of found) held.add(id);
      for (const [id, oldKey] of Object.entries(oldNames)) if (oldKey === key) held.add(id);
    };
    if (group.length > 1) aside('duplicate-name', 'The registry has this name more than once.');
    else if (found.length === 0) aside('unknown-target', 'Nothing here has this name or id.');
    else if (found.length > 1) aside('ambiguous-name', 'More than one target here has this name. The registry must use the id.');
    else if (claims.get(found[0]!.id)!.length > 1) aside('duplicate-name', 'Another row of the registry names the same target.');
    else if (!Array.isArray(capabilities)) aside('invalid-row', 'The capabilities must be a list.');
    else {
      const { id } = found[0]!;
      try {
        const values = { tags: parseTags(capabilities), description: parseDescription(description) };
        wanted.set(id, { values, key });
        const own = valuesOf(db, id, 'operator').description;
        if (own !== null && values.description !== null && own !== values.description) issues.push({ code: 'description-kept', name, message: 'Your own description stays the one that shows.' });
      } catch (error) {
        if (!(error instanceof TagError)) throw error;
        aside(error.code as RegistryIssue['code'], error.message);
      }
    }
  }

  const changes: RegistryChange[] = [];
  const names: Record<string, string> = {};
  let removalHeld = false;
  const imported = db.prepare("SELECT target_id FROM capability_values WHERE origin = 'registry'").all<{ target_id: string }>().map((row) => row.target_id);
  for (const targetId of new Set([...imported, ...wanted.keys()])) {
    const old = valuesOf(db, targetId, 'registry');
    const want = wanted.get(targetId);
    const stays = want === undefined && before !== null && (nameless || held.has(targetId));
    if (stays && !held.has(targetId)) removalHeld = true;
    const after = want?.values ?? (stays ? old : NOTHING);
    const key = want?.key ?? oldNames[targetId];
    if (!sameValues(after, NOTHING) && key !== undefined) names[targetId] = key;
    if (!sameValues(old, after)) {
      changes.push({ targetId, name: candidates.find(({ id }) => id === targetId)?.name ?? targetId, before: old, after });
    }
  }
  if (removalHeld) issues.push({ code: 'removal-held', name: null, message: 'A row without a name could be about any target, so no imported tags were taken away.' });
  return { changes, issues, names };
}

/** Writes an import. `shown`: what the operator saw in the preview. Undefined when the registry is no longer the approved one. */
function write(url: string, document: Document, candidates: readonly TargetCandidate[], shown: { version: number } | null, nowMs: number): RegistryView | undefined {
  const db = database();
  return db.transaction((): RegistryView | undefined => {
    const row = registryRow(db);
    if (shown === null && row?.url !== url) return undefined;
    if (shown !== null && catalogVersion(db) !== shown.version) throw new RegistryError('stale-revision', 'Tags were changed since the preview. Look at a new preview, then import.');
    const before = row?.url === url ? row : null;
    const { changes, issues, names } = plan(db, document.rows, candidates, before);
    const author: TagAuthor = { kind: 'registry', id: url, label: hostOf(url) };
    for (const { targetId, after } of changes) writeValues(db, targetId, 'registry', after, author, nowMs);
    db.prepare(`
      INSERT INTO capability_registry (id, url, approved_at, etag, last_modified, revision, imported_at, checked_at, next_check_at, failures, problem, issues, names)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      ON CONFLICT (id) DO UPDATE SET url = excluded.url, approved_at = excluded.approved_at, etag = excluded.etag, last_modified = excluded.last_modified, revision = excluded.revision,
        imported_at = excluded.imported_at, checked_at = excluded.checked_at, next_check_at = excluded.next_check_at, failures = 0, problem = NULL, issues = excluded.issues, names = excluded.names
    `).run(
      url, before?.approved_at ?? nowMs, document.etag, document.lastModified, (before?.revision ?? 0) + (changes.length > 0 || before === null ? 1 : 0),
      changes.length > 0 || before === null ? nowMs : before.imported_at, nowMs, nowMs + REGISTRY_REFRESH_MS, JSON.stringify(issues), JSON.stringify(names),
    );
    return view()!;
  })();
}

function view(): RegistryView | null {
  const row = registryRow(database());
  return row ? {
    url: row.url, approvedAt: iso(row.approved_at), revision: row.revision, importedAt: iso(row.imported_at), checkedAt: iso(row.checked_at), nextCheckAt: iso(row.next_check_at),
    problem: row.problem === null ? null : JSON.parse(row.problem) as RegistryView['problem'], issues: JSON.parse(row.issues) as RegistryIssue[],
  } : null;
}

/** Reads the file and says what an import would change. Writes nothing. */
async function preview(editor: TagEditor | null, address: unknown, deps: ImportDeps): Promise<RegistryPreview> {
  requireEditor(editor);
  const url = registryAddress(address);
  const document = (await read(url, null, 'foreground', deps))!;
  const candidates = await deps.candidates();
  const db = database();
  return db.transaction((): RegistryPreview => {
    const row = registryRow(db);
    const { changes, issues } = plan(db, document.rows, candidates, row?.url === url ? row : null);
    return { url, digest: document.digest, version: catalogVersion(db), changes, issues };
  }, 'deferred')();
}

/** Approves the address of a preview and imports what the preview showed. */
async function approve(editor: TagEditor | null, shown: { url: unknown; digest: unknown; version: unknown }, deps: ImportDeps): Promise<RegistryView> {
  requireEditor(editor);
  const url = registryAddress(shown.url);
  const document = (await read(url, null, 'foreground', deps))!;
  if (document.digest !== shown.digest) throw new RegistryError('registry-changed', 'The registry was changed since the preview. Look at a new preview, then import.');
  return write(url, document, await deps.candidates(), { version: Number(shown.version) }, Date.now())!;
}

/** Looks at the approved registry again. A failure is kept with its reason, and the tags stay. */
async function look(lane: 'foreground' | 'background', deps: ImportDeps): Promise<RegistryView | null> {
  const row = registryRow(database());
  if (!row) return null;
  try {
    // With rows put aside, the same file can mean something else today: a new bot may have the missing name.
    const complete = (JSON.parse(row.issues) as RegistryIssue[]).every(({ code }) => code === 'description-kept');
    const document = await read(row.url, complete ? row : null, lane, deps);
    if (document !== null) write(row.url, document, await deps.candidates(), null, Date.now());
    else database().prepare('UPDATE capability_registry SET checked_at = ?, next_check_at = ?, failures = 0, problem = NULL WHERE url = ?').run(Date.now(), Date.now() + REGISTRY_REFRESH_MS, row.url);
  } catch (error) {
    // The operator's network is to be spared now; nothing is wrong with the registry.
    if (error instanceof NetworkPausedError) return view();
    if (!(error instanceof RegistryError)) console.warn(`[tags-import] the registry could not be imported: ${error instanceof Error ? error.message : 'unknown error'}`);
    const { code, message } = error instanceof RegistryError ? error : new RegistryError('import-failed', 'Overdeck could not import the registry. Its log says why.');
    const now = Date.now();
    const retryAt = now + Math.min(REGISTRY_RETRY_MS * 2 ** row.failures, REGISTRY_RETRY_MAX_MS);
    const byTimer = lane === 'background';
    database().prepare('UPDATE capability_registry SET checked_at = ?, next_check_at = ?, failures = failures + ?, problem = ? WHERE url = ?')
      .run(now, byTimer ? retryAt : Math.min(row.next_check_at, retryAt), byTimer ? 1 : 0, JSON.stringify({ code, message, at: iso(now) }), row.url);
  }
  return view();
}

async function refresh(editor: TagEditor | null, deps: ImportDeps): Promise<RegistryView> {
  requireEditor(editor);
  const seen = await look('foreground', deps);
  if (seen === null) throw new RegistryError('no-registry', 'No registry is approved.');
  return seen;
}

/** Ends the import: nothing is read any more, and the imported tags go. The operator's own stay. */
function remove(editor: TagEditor | null): void {
  requireEditor(editor);
  const db = database();
  db.transaction(() => {
    for (const { target_id } of db.prepare("SELECT target_id FROM capability_values WHERE origin = 'registry'").all<{ target_id: string }>()) {
      writeValues(db, target_id, 'registry', NOTHING, { kind: 'operator', id: editor.id, label: editor.label }, Date.now());
    }
    db.exec('DELETE FROM capability_registry');
  })();
}

/** Looks again when it is time, and calls `looked` after it. Only the primary dashboard starts it. Answers how to stop it. */
export function startRegistryRefresh(deps: ImportDeps, looked: () => Promise<void> = async () => {}): () => void {
  let busy = false;
  const timer = setInterval(() => {
    const row = busy ? undefined : registryRow(database());
    if (!row || Date.now() < row.next_check_at) return;
    busy = true;
    look('background', deps)
      .then(looked)
      .catch((error: unknown) => console.warn(`[tags-import] the look at the registry failed: ${error instanceof Error ? error.message : 'unknown error'}`))
      .finally(() => { busy = false; });
  }, TICK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

export const importTags = { preview, approve, refresh, remove, view };
