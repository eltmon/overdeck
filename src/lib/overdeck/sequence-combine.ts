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
import { decide, refused, taken, type Combined, type PlanFileVersions, type Side } from './combine-values.js';

interface Setting {
  /** What a person reads when both sides changed it. */
  readonly name: string;
  readonly value: unknown;
  /** The issue that must be ranked for the setting to have a place. */
  readonly issue?: string;
  /** The sequencer sets it too, for an issue it ranks for the first time. */
  readonly shared?: true;
}

/** One version of the file: its settings, and the issues that it ranks. */
interface Version {
  readonly settings: ReadonlyMap<string, Setting>;
  readonly issues: ReadonlySet<string>;
}
const versionOf = (doc: SequenceDoc): Version => ({ settings: settingsOf(doc), issues: new Set(doc.nodes.map((node) => node.issue)) });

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
    if (gate !== 'auto') settings.set(`gate ${issue}`, { name: `the gate of ${issue}`, value: gate, issue, shared: true });
    if (planning !== 'auto') settings.set(`planning ${issue}`, { name: `the planning of ${issue}`, value: planning, issue, shared: true });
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
  /** A setting of the older side that is not in the result. */
  readonly warning?: string;
}

export async function combineSequence(path: string, versions: PlanFileVersions & { local: string; upstream: string }): Promise<Combined<CombinedSequence>> {
  const [localFile, upstreamFile] = [parseSequenceMd(versions.local), parseSequenceMd(versions.upstream)];
  const baseFile = versions.base === null ? null : parseSequenceMd(versions.base);
  if (!localFile.ok || !upstreamFile.ok || baseFile?.ok === false) return refused(`${path} was changed on both sides, and one version cannot be read`, 'the backlog order was changed in two places, and one version cannot be read');
  const [mineAt, theirsAt] = [Date.parse(localFile.doc.generatedAt), Date.parse(upstreamFile.doc.generatedAt)];
  if (Number.isNaN(mineAt) || Number.isNaN(theirsAt)) return refused(`${path} was changed on both sides, and one version has no date`, 'the backlog order was changed in two places, and one version has no date');

  const localWins = mineAt >= theirsAt;
  const [local, upstream] = [versionOf(localFile.doc), versionOf(upstreamFile.doc)];
  const base: Version = baseFile ? versionOf(baseFile.doc) : { settings: new Map(), issues: new Set() };
  const winner = localWins ? local : upstream;
  const read = (text: string | null): Version | null => {
    const parsed = text === null ? null : parseSequenceMd(text);
    return parsed?.ok ? versionOf(parsed.doc) : null;
  };
  const earlier = { local: await versions.history('local', read), upstream: await versions.history('upstream', read) };

  const settings = new Map<string, Setting>();
  const [unranked, overruled]: [string[], string[]] = [[], []];
  for (const key of new Set([base, local, upstream].flatMap((version) => [...version.settings.keys()]))) {
    const setting = (winner.settings.get(key) ?? local.settings.get(key) ?? upstream.settings.get(key) ?? base.settings.get(key))!;
    const { issue } = setting;
    // A ranking without the issue says nothing about its settings.
    const speaks = (version: Version | null): version is Version => version !== null && (issue === undefined || version.issues.has(issue));
    const before = base.settings.get(key)?.value;
    const valueIn = (version: Version) => (speaks(version) ? version.settings.get(key)?.value : before);
    const valuesOf = (side: Side) => earlier[side].filter(speaks).map((version) => version.settings.get(key)?.value);
    let picked = decide({
      base: before, local: valueIn(local), upstream: valueIn(upstream),
      earlier: { local: valuesOf('local'), upstream: valuesOf('upstream') },
    });
    if (!picked && setting.shared && !base.issues.has(issue!)) {
      picked = { value: valueIn(winner) };
      overruled.push(setting.name);
    }
    if (!picked) return refused(`${setting.name} was changed on both sides (${path})`, `${setting.name} was changed differently in two places`);
    if (picked.value === undefined) continue;
    if (speaks(winner)) settings.set(key, { ...setting, value: picked.value });
    else if (!isDeepStrictEqual(picked.value, before)) unranked.push(setting.name);
  }

  const warnings = [
    ...(unranked.length > 0 ? [`the newer backlog sequence does not rank the issue, so this was left out: ${unranked.join(', ')}`] : []),
    ...(overruled.length > 0 ? [`both sides set a value for a new issue, and the newer backlog sequence counts: ${overruled.join(', ')}`] : []),
  ];
  const warning = warnings.length > 0 ? { warning: warnings.join('; ') } : {};
  const values = (map: ReadonlyMap<string, Setting>) => new Map([...map].map(([key, { value }]) => [key, value]));
  if (isDeepStrictEqual(values(settings), values(winner.settings))) return taken({ text: localWins ? versions.local : versions.upstream, ...warning });
  const [winnerDoc, loserDoc] = localWins ? [localFile.doc, upstreamFile.doc] : [upstreamFile.doc, localFile.doc];
  try {
    return taken({ text: renderSequenceMd(withSettings(winnerDoc, loserDoc, settings)), ...warning });
  } catch (error) {
    if (error instanceof SequenceCycleError) return refused(`the dependencies of both sides form a circle: ${error.cycle.join(' → ')} (${path})`, `the dependencies set in two places form a circle: ${error.cycle.join(' → ')}`);
    throw error;
  }
}
