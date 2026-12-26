/**
 * PAN-4166: combines two versions of `.pan/backlog/sequence.md`.
 *
 * The newer ranking wins as a whole. But the file also holds what the operator
 * set: dependencies (added or dismissed), zones, zone entries, `gate` and
 * `planning`. No other file has them, so each is merged on its own against the
 * common base. Inside one checkout `writeSequenceMd` keeps them; this keeps
 * them between two.
 */
import { isDeepStrictEqual } from 'node:util';

import { canonicalizeSequence, mergeOperatorState, SequenceCycleError } from '../backlog/sequence-canonical.js';
import { parseSequenceMd, renderSequenceMd } from '../backlog/sequence-io.js';
import type { SequenceDoc, SequenceNode } from '../backlog/types.js';
import { pick, refused, taken, type Combined, type PlanFileVersions } from './combine-values.js';

interface Setting {
  /** What a person reads when both sides changed it. */
  readonly name: string;
  readonly value: unknown;
  /** The issue that must be ranked for the setting to have a place. */
  readonly issue?: string;
}

/** Everything in the file that the operator owns, by key. A default value is not listed. */
function settingsOf(doc: SequenceDoc): Map<string, Setting> {
  const settings = new Map<string, Setting>();
  for (const edge of doc.edges) {
    if (edge.source === 'operator') settings.set(`edge ${edge.from} ${edge.to} ${edge.type}`, { name: `the dependency between ${edge.from} and ${edge.to}`, value: edge });
  }
  for (const zone of doc.zones) {
    if (zone.source === 'operator') settings.set(`zone ${zone.id}`, { name: `the zone "${zone.id}"`, value: zone });
  }
  for (const { issue, zones, gate, planning } of doc.nodes) {
    for (const entry of zones) {
      if (entry.source === 'operator') settings.set(`member ${issue} ${entry.zone}`, { name: `the zone "${entry.zone}" of ${issue}`, value: entry, issue });
    }
    if (gate !== 'auto') settings.set(`gate ${issue}`, { name: `the gate of ${issue}`, value: gate, issue });
    if (planning !== 'auto') settings.set(`planning ${issue}`, { name: `the planning of ${issue}`, value: planning, issue });
  }
  return settings;
}

/** `winner` with exactly these operator settings. */
function withSettings(winner: SequenceDoc, loser: SequenceDoc, settings: ReadonlyMap<string, Setting>): SequenceDoc {
  const valuesOf = <T>(kind: string): T[] => [...settings].filter(([key]) => key.startsWith(`${kind} `)).map(([, { value }]) => value as T);
  const own = (node: SequenceNode): SequenceNode => ({
    ...node,
    gate: (settings.get(`gate ${node.issue}`)?.value ?? 'auto') as SequenceNode['gate'],
    planning: (settings.get(`planning ${node.issue}`)?.value ?? 'auto') as SequenceNode['planning'],
    zones: valuesOf<SequenceNode['zones'][number]>(`member ${node.issue}`),
  });
  const known = new Set(winner.zones.map((zone) => zone.id));
  const prior: SequenceDoc = {
    ...winner,
    edges: valuesOf('edge'),
    // A kept zone entry can name a zone that only the other side lists.
    zones: [...valuesOf<SequenceDoc['zones'][number]>('zone'), ...[...winner.zones, ...loser.zones.filter((zone) => !known.has(zone.id))].filter((zone) => zone.source !== 'operator')],
    nodes: winner.nodes.map(own),
  };
  const nodes = winner.nodes.map((node) => ({ ...node, gate: own(node).gate, planning: own(node).planning }));
  return canonicalizeSequence(mergeOperatorState(prior, { ...winner, nodes }));
}

export interface CombinedSequence {
  readonly text: string;
  /** A setting that was left out, because the newer ranking no longer has its issue. */
  readonly warning?: string;
}

export function combineSequence(path: string, versions: PlanFileVersions & { local: string; upstream: string }): Combined<CombinedSequence> {
  const [local, upstream] = [parseSequenceMd(versions.local), parseSequenceMd(versions.upstream)];
  const base = versions.base === null ? null : parseSequenceMd(versions.base);
  if (!local.ok || !upstream.ok || base?.ok === false) return refused(`${path} was changed on both sides, and one version cannot be read`);
  const [mineAt, theirsAt] = [Date.parse(local.doc.generatedAt), Date.parse(upstream.doc.generatedAt)];
  if (Number.isNaN(mineAt) || Number.isNaN(theirsAt)) return refused(`${path} was changed on both sides, and one version has no date`);

  const localWins = mineAt >= theirsAt;
  const [winner, loser] = localWins ? [local.doc, upstream.doc] : [upstream.doc, local.doc];
  const [winnerIssues, loserIssues] = [winner, loser].map((doc) => new Set(doc.nodes.map((node) => node.issue)));
  const [was, winning, losing] = [base?.doc ? settingsOf(base.doc) : new Map<string, Setting>(), settingsOf(winner), settingsOf(loser)];

  const settings = new Map<string, Setting>();
  const left: string[] = [];
  for (const key of new Set([...was.keys(), ...winning.keys(), ...losing.keys()])) {
    const [before, first, second] = [was.get(key), winning.get(key), losing.get(key)];
    const setting = (first ?? second ?? before)!;
    if (setting.issue && !winnerIssues!.has(setting.issue)) {
      if (!isDeepStrictEqual(second?.value, before?.value) && loserIssues!.has(setting.issue)) left.push(setting.name);
      continue;
    }
    // A ranking without the issue says nothing about its settings.
    const other = setting.issue && !loserIssues!.has(setting.issue) ? before : second;
    const picked = pick(before?.value, first?.value, other?.value);
    if (!picked) return refused(`${setting.name} was changed on both sides (${path})`);
    if (picked.value !== undefined) settings.set(key, { ...setting, value: picked.value });
  }

  const warning = left.length > 0 ? { warning: `the newer backlog sequence does not rank the issue, so this was left out: ${left.join(', ')}` } : {};
  const values = (map: ReadonlyMap<string, Setting>) => new Map([...map].map(([key, { value }]) => [key, value]));
  if (isDeepStrictEqual(values(settings), values(winning))) return taken({ text: localWins ? versions.local : versions.upstream, ...warning });
  try {
    return taken({ text: renderSequenceMd(withSettings(winner, loser, settings)), ...warning });
  } catch (error) {
    if (error instanceof SequenceCycleError) return refused(`the dependencies of both sides form a circle: ${error.cycle.join(' → ')} (${path})`);
    throw error;
  }
}
