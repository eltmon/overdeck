import { epicMembers } from './sequence-canonical.js';
import { ZONE_ID_RE } from './types.js';
import type { SequenceDoc, SequenceEdge } from './types.js';

/**
 * PAN-6394: the result of an operator correction to the sequence. Each
 * applier mutates `doc` in place and returns this; the caller only writes
 * the file back when `ok` is true.
 */
export type SequenceEditResult =
  | { ok: true }
  | { ok: false; code: 'invalid' | 'not-found' | 'conflict'; error: string };

function findUnblocksEdge(doc: SequenceDoc, from: string, to: string, opts?: { operatorOnly?: boolean }): SequenceEdge | undefined {
  return doc.edges.find(
    (e) => e.from === from && e.to === to && e.type === 'unblocks' && (!opts?.operatorOnly || e.source === 'operator'),
  );
}

/** Replaces an existing operator unblocks edge for the pair, or appends one. */
function putOperatorUnblocksEdge(doc: SequenceDoc, edge: SequenceEdge): void {
  const idx = doc.edges.findIndex(
    (e) => e.from === edge.from && e.to === edge.to && e.type === 'unblocks' && e.source === 'operator',
  );
  if (idx === -1) doc.edges.push(edge);
  else doc.edges[idx] = edge;
}

/**
 * PAN-6394 FR-6/FR-30: add, dismiss or remove an operator dependency edge.
 * `from` is the blocker. The write door drops the sequencer's own copy of
 * the pair on the next write (canonicalizeSequence step c); this function
 * never needs to delete it itself.
 */
export function applyDependencyEdit(doc: SequenceDoc, body: Record<string, unknown>): SequenceEditResult {
  const from = String(body['from'] ?? '').trim().toUpperCase();
  const to = String(body['to'] ?? '').trim().toUpperCase();
  const action = body['action'];

  if (!from || !to) return { ok: false, code: 'invalid', error: 'from and to are required' };

  if (action === 'add') {
    if (from === to) return { ok: false, code: 'invalid', error: `from and to must differ: ${from}` };
    const fromNode = doc.nodes.find((n) => n.issue === from);
    const toNode = doc.nodes.find((n) => n.issue === to);
    if (!fromNode) return { ok: false, code: 'not-found', error: `${from} is not a node` };
    if (!toNode) return { ok: false, code: 'not-found', error: `${to} is not a node` };
    const members = epicMembers(doc.edges);
    if (members.get(from)?.has(to) || members.get(to)?.has(from)) {
      return { ok: false, code: 'invalid', error: `${from} and ${to} are an epic and its own member` };
    }
    putOperatorUnblocksEdge(doc, { from, to, type: 'unblocks', source: 'operator', confidence: 1 });
    return { ok: true };
  }

  if (action === 'dismiss') {
    if (!findUnblocksEdge(doc, from, to)) {
      return { ok: false, code: 'not-found', error: `No dependency ${from} \u2192 ${to}.` };
    }
    putOperatorUnblocksEdge(doc, { from, to, type: 'unblocks', source: 'operator', confidence: 1, dismissed: true });
    return { ok: true };
  }

  if (action === 'remove') {
    const existing = findUnblocksEdge(doc, from, to, { operatorOnly: true });
    if (!existing) {
      return {
        ok: false,
        code: 'not-found',
        error: `No operator dependency ${from} \u2192 ${to}. Use dismiss to reject the sequencer's.`,
      };
    }
    doc.edges.splice(doc.edges.indexOf(existing), 1);
    return { ok: true };
  }

  return { ok: false, code: 'invalid', error: `action must be add, dismiss, or remove: ${String(action)}` };
}

/**
 * PAN-6394 FR-6: add, exclude or clear an issue's operator zone entry. An
 * ai-inferred entry is never touched — `clear` only deletes the operator
 * entry, which brings the ai-inferred guess back into effect at once.
 */
export function applyZoneMembershipEdit(doc: SequenceDoc, body: Record<string, unknown>): SequenceEditResult {
  const issueId = String(body['issueId'] ?? '').trim().toUpperCase();
  const zone = String(body['zone'] ?? '').trim();
  const action = body['action'];

  if (!issueId) return { ok: false, code: 'invalid', error: 'issueId is required' };
  const node = doc.nodes.find((n) => n.issue === issueId);
  if (!node) return { ok: false, code: 'not-found', error: `${issueId} is not a node` };
  if (node.isEpic) return { ok: false, code: 'invalid', error: `${issueId} is an epic; set zones on its children.` };

  if (action === 'add' || action === 'exclude') {
    if (!zone) return { ok: false, code: 'invalid', error: 'zone is required' };
    if (!doc.zones.some((z) => z.id === zone)) return { ok: false, code: 'not-found', error: `${zone} is not a zone` };
    const idx = node.zones.findIndex((z) => z.zone === zone && z.source === 'operator');
    const entry = { zone, source: 'operator' as const, confidence: 1, ...(action === 'exclude' ? { excluded: true } : {}) };
    if (idx === -1) node.zones.push(entry);
    else node.zones[idx] = entry;
    return { ok: true };
  }

  if (action === 'clear') {
    if (!zone) return { ok: false, code: 'invalid', error: 'zone is required' };
    const idx = node.zones.findIndex((z) => z.zone === zone && z.source === 'operator');
    if (idx === -1) return { ok: false, code: 'not-found', error: `No operator zone entry for ${zone} on ${issueId}.` };
    node.zones.splice(idx, 1);
    return { ok: true };
  }

  return { ok: false, code: 'invalid', error: `action must be add, exclude, or clear: ${String(action)}` };
}

/**
 * PAN-6394 FR-6: create, update or delete a zone in the top-level catalog.
 * The id never changes once created; `update` only changes title and/or
 * paths. `delete` leaves every node zone entry naming the id in place — the
 * write door drops them on the next write (canonicalizeSequence step e).
 */
export function applyZoneCatalogEdit(doc: SequenceDoc, body: Record<string, unknown>): SequenceEditResult {
  const action = body['action'];
  const id = String(body['id'] ?? '').trim();
  const titleRaw = body['title'];
  const pathsRaw = body['paths'];

  if (!ZONE_ID_RE.test(id)) return { ok: false, code: 'invalid', error: `id must be kebab-case: ${id}` };

  const titleProvided = titleRaw !== undefined;
  const pathsProvided = pathsRaw !== undefined;
  const titleValid = typeof titleRaw === 'string' && titleRaw.length > 0;
  const pathsValid =
    Array.isArray(pathsRaw) && pathsRaw.length > 0 && pathsRaw.every((p) => typeof p === 'string' && p.length > 0);

  if (action === 'create') {
    if (doc.zones.some((z) => z.id === id)) return { ok: false, code: 'conflict', error: `zone ${id} already exists` };
    if (!titleValid) return { ok: false, code: 'invalid', error: 'title must be a non-empty string' };
    if (!pathsValid) return { ok: false, code: 'invalid', error: 'paths must be a non-empty string[]' };
    doc.zones.push({ id, title: titleRaw as string, paths: pathsRaw as string[], source: 'operator' });
    return { ok: true };
  }

  if (action === 'update') {
    const zone = doc.zones.find((z) => z.id === id);
    if (!zone) return { ok: false, code: 'not-found', error: `zone ${id} not found` };
    if (!titleProvided && !pathsProvided) return { ok: false, code: 'invalid', error: 'title or paths is required' };
    if (titleProvided && !titleValid) return { ok: false, code: 'invalid', error: 'title must be a non-empty string' };
    if (pathsProvided && !pathsValid) return { ok: false, code: 'invalid', error: 'paths must be a non-empty string[]' };
    if (titleProvided) zone.title = titleRaw as string;
    if (pathsProvided) zone.paths = pathsRaw as string[];
    zone.source = 'operator';
    return { ok: true };
  }

  if (action === 'delete') {
    const idx = doc.zones.findIndex((z) => z.id === id);
    if (idx === -1) return { ok: false, code: 'not-found', error: `zone ${id} not found` };
    doc.zones.splice(idx, 1);
    return { ok: true };
  }

  return { ok: false, code: 'invalid', error: `action must be create, update, or delete: ${String(action)}` };
}
