import { copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseSequenceJson } from './types.js';
import type { SequenceDoc, SequenceEdge, SequenceNode, SequenceParseError, ZoneMembership } from './types.js';
import { canonicalizeSequence, mergeOperatorState } from './sequence-canonical.js';
import { getProjectPanPaths } from '../pan-dir/specs.js';

const MACHINE_MARKER = '<!-- machine-readable; do not hand-edit below this line -->';
const TOP_TIER_SIZE = 80;

/**
 * PAN-1999 D-11: the one backlog dir resolver, `<plan home>/.pan/backlog`.
 * Every backlog file path builds on it. Pass a project root (registered
 * checkout or workspace), never a plan home.
 */
export function backlogDirFor(projectRoot: string): string {
  return join(getProjectPanPaths(projectRoot).panDir, 'backlog');
}

/** The committed ranked backlog. `writeSequenceMd` is its only writer. */
export function sequenceMdPath(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'sequence.md');
}

/** PAN-6394 FR-10: where the sequencer writes its JSON before submitting it. */
export function sequenceResultPath(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'sequence-result.json');
}

/** The manifest of open issues the sequencer ranks (scratch, never committed). */
export function manifestPathFor(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'manifest.json');
}

/** The copy of the manifest the last submitted pass ranked (PAN-5357 FR-11). */
export function examinedManifestPathFor(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'examined-manifest.json');
}

/** The order key of the pass being spawned, `backlogOrderKey` (PAN-7460, scratch). */
export function orderKeyPathFor(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'order-key.txt');
}

/** The order key of the last submitted pass; an automatic pass runs only when the key differs. */
export function examinedOrderKeyPathFor(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'examined-order-key.txt');
}

/** Per-issue body files the sequencer reads, `bodies/<ISSUE-ID>.md` (PAN-1999 D-6). */
export function bodiesDirFor(projectRoot: string): string {
  return join(backlogDirFor(projectRoot), 'bodies');
}

export type ParseSequenceMdResult = { ok: true; doc: SequenceDoc } | SequenceParseError;

export function parseSequenceMd(markdown: string): ParseSequenceMdResult {
  const markerIdx = markdown.indexOf(MACHINE_MARKER);
  const searchText = markerIdx >= 0 ? markdown.slice(markerIdx) : markdown;

  const fenceMatch = searchText.match(/```json\s*\n([\s\S]*?)```/);
  if (!fenceMatch) {
    return { ok: false, error: 'No fenced JSON block found in sequence.md' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fenceMatch[1]);
  } catch (e) {
    return { ok: false, error: `JSON parse failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  return parseSequenceJson(parsed);
}

/**
 * D-16: lists each stored zone once, sorted by id, with no threshold and no
 * plan data applied. An operator entry (excluded or not) hides an AI entry
 * for the same zone.
 */
function renderZonesCell(zones: ZoneMembership[]): string {
  const byId = new Map<string, ZoneMembership>();
  for (const z of zones) {
    const existing = byId.get(z.zone);
    if (!existing || (existing.source !== 'operator' && z.source === 'operator')) byId.set(z.zone, z);
  }
  return [...byId.keys()]
    .sort()
    .map((id) => {
      const z = byId.get(id)!;
      if (z.source === 'operator') return z.excluded ? `not ${id}` : id;
      return `${id} (${z.confidence.toFixed(2)})`;
    })
    .join(', ');
}

function renderTable(nodes: SequenceNode[]): string {
  const header = '| rank | issue | size | importance | condition | epic | depends-on | zones | why |';
  const sep = '|------|-------|------|------------|-----------|------|------------|-------|-----|';
  const rows = nodes.map((n) =>
    `| ${n.rank} | ${n.issue} | ${n.size} | ${n.importance} | ${n.condition} | ${n.isEpic ? '✓' : ''} | ${n.dependsOn.join(', ')} | ${renderZonesCell(n.zones)} | ${n.why} |`
  );
  return [header, sep, ...rows].join('\n');
}

function renderRationaleSection(nodes: SequenceNode[]): string {
  const topTier = nodes.slice(0, TOP_TIER_SIZE).filter((n) => n.rationale);
  if (topTier.length === 0) return '';
  const lines = ['## Rationale detail', ''];
  for (const n of topTier) {
    lines.push(`### ${n.issue} (rank ${n.rank})`, '', n.rationale!, '');
  }
  return lines.join('\n');
}

/** PAN-5357: deterministic node order so array order never changes the rendered bytes. */
function sortNodes(nodes: SequenceNode[]): SequenceNode[] {
  return [...nodes].sort(
    (a, b) => a.rank - b.rank || a.issue.localeCompare(b.issue) || JSON.stringify(a).localeCompare(JSON.stringify(b)),
  );
}

/** PAN-5357: deterministic edge order so array order never changes the rendered bytes. */
function sortEdges(edges: SequenceEdge[]): SequenceEdge[] {
  const key = (e: SequenceEdge): string => `${e.from}\u0000${e.to}\u0000${e.type}\u0000${e.source}`;
  return [...edges].sort((a, b) => key(a).localeCompare(key(b)) || a.confidence - b.confidence);
}

/** PAN-5357: the full sequence.md rendering, as a pure function of the doc. */
export function renderSequenceMd(doc: SequenceDoc): string {
  const sortedNodes = sortNodes(doc.nodes);
  const canonical: SequenceDoc = { ...doc, nodes: sortedNodes, edges: sortEdges(doc.edges) };
  const header = `# Backlog Sequence\n\n_Last sequenced: ${doc.generatedAt} · model: ${doc.model} · open: ${doc.openCount}_\n`;
  const table = renderTable(sortedNodes);
  const rationale = renderRationaleSection(sortedNodes);
  // A backtick can only appear inside a JSON string value here (backtick is
  // not JSON punctuation), so it is always safe to escape every one as
  // \u0060 — JSON.parse decodes it back to the exact character on read.
  // Without this, three backticks inside any string (e.g. an operator's
  // zone title) would close the fence early and the file would stop parsing.
  const json = JSON.stringify(canonical, null, 2).replace(/`/g, '\\u0060');
  const machineBlock = `${MACHINE_MARKER}\n\n\`\`\`json\n${json}\n\`\`\`\n`;

  const parts = [header, table];
  if (rationale) parts.push(rationale);
  parts.push(machineBlock);

  return parts.join('\n\n');
}

/**
 * PAN-5357 FR-11: the submission path records which manifest it ranked, so the
 * auto-trigger can tell "nothing changed since the last submitted pass" from
 * "nothing changed since the last spawn attempt". Operator edits never call this.
 */
function recordExaminedManifest(projectRoot: string): void {
  const manifestPath = manifestPathFor(projectRoot);
  if (existsSync(manifestPath)) copyFileSync(manifestPath, examinedManifestPathFor(projectRoot));
  const keyPath = orderKeyPathFor(projectRoot);
  if (existsSync(keyPath)) copyFileSync(keyPath, examinedOrderKeyPathFor(projectRoot));
}

export interface WriteSequenceMdResult {
  written: boolean;
}

export interface WriteSequenceMdOpts {
  /**
   * Set to true when the caller is an operator-facing route that has already
   * applied the intended field value to the doc. Skips the prior-file
   * preservation step so operators can reset gate/planning back to 'auto'.
   *
   * When false/absent (AI resequence path), prior non-'auto' operator fields
   * and in-pipeline ranks are carried forward from the on-disk file (FR-13,
   * FR-15, FR-16, FR-17).
   */
  operatorEdit?: boolean;
}

/**
 * Write sequence.md, merging operator-owned state from the prior file, then
 * canonicalizing the result (PAN-6394 D-1).
 *
 * Merge rules for AI resequence (operatorEdit absent/false):
 * - gate !== 'auto' in prior → carry forward (operator-set)
 * - planning !== 'auto' in prior → carry forward (operator-set)
 * - in-pipeline issues (live workspace or non-pending review) → carry forward rank/why/rationale
 * - edges, the zone catalog and node zone entries with source === 'operator'
 *   in prior → always preserved verbatim, from the prior file only, never
 *   from the submission (D-2); see mergeOperatorState in sequence-canonical.ts.
 *
 * For explicit operator edits (operatorEdit: true), the doc already contains
 * the correct operator-intended value; prior-preservation is skipped entirely.
 */
export function writeSequenceMd(projectRoot: string, doc: SequenceDoc, opts?: WriteSequenceMdOpts): WriteSequenceMdResult {
  const outPath = sequenceMdPath(projectRoot);

  // PAN-5357: read the prior file once, whatever opts?.operatorEdit is, so the
  // change-detection below can compare against it either way.
  const priorText = existsSync(outPath) ? readFileSync(outPath, 'utf-8') : null;
  const priorParsed = priorText !== null ? parseSequenceMd(priorText) : null;

  // Load prior sequence for merge-preservation (AI resequence path only)
  let priorNodeMap = new Map<string, SequenceNode>();
  if (!opts?.operatorEdit && priorParsed?.ok) {
    priorNodeMap = new Map(priorParsed.doc.nodes.map((n) => [n.issue, n]));
  }

  // Detect in-pipeline (pinned) issues: an issue with a live workspace is
  // already being worked and must keep its rank. PAN-3917 removed the second
  // signal (a stored non-pending review status); the workspace directory is
  // git's own evidence that work started.
  const workspacesDir = join(projectRoot, 'workspaces');
  const isPinned = (issueId: string): boolean =>
    existsSync(join(workspacesDir, `feature-${issueId.toLowerCase()}`));

  // Merge operator-owned fields into each node
  const mergedNodes: SequenceNode[] = doc.nodes.map((node) => {
    const prior = priorNodeMap.get(node.issue);
    if (!prior) return node;
    // Preserve operator-set gate and planning
    const gate = prior.gate !== 'auto' ? prior.gate : node.gate;
    const planning = prior.planning !== 'auto' ? prior.planning : node.planning;
    // Preserve rank/why/rationale for pinned (in-pipeline) issues
    if (isPinned(node.issue)) {
      return { ...node, gate, planning, rank: prior.rank, why: prior.why, rationale: prior.rationale };
    }
    return { ...node, gate, planning };
  });

  // PAN-6394 D-2: on the sequencer path, when the prior file parsed, operator
  // edges, zones and zone entries come only from the prior file, never from
  // the submission.
  const preMergedDoc: SequenceDoc =
    !opts?.operatorEdit && priorParsed?.ok
      ? mergeOperatorState(priorParsed.doc, { ...doc, nodes: mergedNodes })
      : { ...doc, nodes: mergedNodes };

  const mergedDoc: SequenceDoc = canonicalizeSequence(preMergedDoc);

  // PAN-5357 FR-2: if the only difference from the prior file is generatedAt,
  // skip the write so an unchanged ranking produces nothing for git to commit.
  if (priorText !== null && priorParsed?.ok) {
    const sameButTimestamp = renderSequenceMd({ ...mergedDoc, generatedAt: priorParsed.doc.generatedAt });
    if (sameButTimestamp === priorText) {
      if (!opts?.operatorEdit) {
        // FR-3: bump mtime so getSequencerRunStatus still sees a fresh sequence.
        const now = new Date();
        utimesSync(outPath, now, now);
        recordExaminedManifest(projectRoot);
      }
      return { written: false };
    }
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderSequenceMd(mergedDoc), 'utf-8');
  if (!opts?.operatorEdit) recordExaminedManifest(projectRoot);
  return { written: true };
}
