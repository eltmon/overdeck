/** PAN-4166: the newer ranking wins, and what the operator set on either side stays. */
import { describe, expect, it } from 'vitest';

import { parseSequenceMd, renderSequenceMd } from '../../backlog/sequence-io.js';
import type { SequenceDoc, SequenceEdge, SequenceNode } from '../../backlog/types.js';
import { combineSequence } from '../sequence-combine.js';

const PATH = '.pan/backlog/sequence.md';
const node = (issue: string, rank: number, extra: Partial<SequenceNode> = {}): SequenceNode => ({
  issue, rank, size: 'M', importance: 'high', score: 50, condition: 'ok', dependsOn: [], zones: [], why: 'Why.', gate: 'auto', planning: 'auto', ...extra,
});
const edge = (from: string, to: string, extra: Partial<SequenceEdge> = {}): SequenceEdge =>
  ({ from, to, type: 'unblocks', source: 'operator', confidence: 1, ...extra });
const sequence = (minute: number, extra: Partial<SequenceDoc> = {}): string => renderSequenceMd({
  version: 2, project: 'overdeck', generatedAt: `2026-12-26T10:${String(minute).padStart(2, '0')}:00.000Z`, model: `m${minute}`, pass: 'incremental',
  openCount: 2, zones: [], nodes: [node('PAN-1', 1), node('PAN-2', 2)], edges: [], ...extra,
});
const combine = (base: string | null, local: string, upstream: string, earlierLocal: string[] = []) => combineSequence(PATH, {
  base, local, upstream, history: async (side, read) => (side === 'local' ? [...earlierLocal, local] : [upstream]).map(read),
});
function docOf(result: Awaited<ReturnType<typeof combine>>): SequenceDoc {
  if (!result.ok) throw new Error(result.reason);
  const parsed = parseSequenceMd(result.value.text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.doc;
}

const planned = (minute: number, planning: SequenceNode['planning']) => sequence(minute, { nodes: [node('PAN-1', 1), node('PAN-2', 2, { planning })] });

describe('combineSequence', () => {
  const edited = { edges: [edge('PAN-1', 'PAN-2')], nodes: [node('PAN-1', 1), node('PAN-2', 2, { planning: 'interactive', gate: 'blocked' })] };

  it.each([['upstream', true], ['local', false]])('keeps an operator edit of %s when the other side is newer', async (_side, onUpstream) => {
    const [older, newer] = [sequence(5, edited), sequence(10)];
    const doc = docOf(await (onUpstream ? combine(sequence(0), newer, older) : combine(sequence(0), older, newer)));

    expect(doc.model).toBe('m10');
    expect(doc.edges).toEqual([edge('PAN-1', 'PAN-2')]);
    expect(doc.nodes[1]).toMatchObject({ issue: 'PAN-2', planning: 'interactive', gate: 'blocked', dependsOn: ['PAN-1'] });
  });

  it('takes the newer file byte for byte when the other side changed no setting', async () => {
    const newer = sequence(10, edited);
    expect(await combine(sequence(0, edited), newer, sequence(5, edited))).toEqual({ ok: true, value: { text: newer } });
  });

  it('keeps a removal and a dismissal by the operator', async () => {
    const base = sequence(0, { edges: [edge('PAN-1', 'PAN-2'), edge('PAN-2', 'PAN-1', { dismissed: true })] });
    const doc = docOf(await combine(base, sequence(10, { edges: [edge('PAN-1', 'PAN-2'), edge('PAN-2', 'PAN-1', { dismissed: true })] }), sequence(5, { edges: [edge('PAN-2', 'PAN-1', { dismissed: true })] })));
    expect(doc.edges).toEqual([edge('PAN-2', 'PAN-1', { dismissed: true })]);
  });

  it('keeps a zone and a zone entry of the operator, also when only the older side lists the zone', async () => {
    const zones = [{ id: 'web', title: 'Web', paths: ['src/web'], source: 'operator' as const }, { id: 'guess', title: 'Guess', paths: ['src/g'], source: 'ai-inferred' as const }];
    const entries = [{ zone: 'guess', source: 'operator' as const, confidence: 1 }, { zone: 'web', source: 'operator' as const, confidence: 1, excluded: true }];
    const doc = docOf(await combine(sequence(0), sequence(10), sequence(5, { zones, nodes: [node('PAN-1', 1, { zones: entries }), node('PAN-2', 2)] })));
    expect(doc.zones.map((zone) => zone.id)).toEqual(['guess', 'web']);
    expect(doc.nodes[0]?.zones).toEqual(entries);
  });

  it('refuses by name when both sides changed the same setting differently', async () => {
    expect(await combine(sequence(0), planned(10, 'skip'), planned(5, 'interactive')))
      .toEqual({ ok: false, reason: `the planning of PAN-2 was changed on both sides (${PATH})`, plain: 'the planning of PAN-2 was changed differently in two places' });
  });

  it('takes the newer value for an issue that both sides rank for the first time, and says so', async () => {
    const base = sequence(0, { nodes: [node('PAN-1', 1)] });
    const result = await combine(base, planned(10, 'skip'), planned(5, 'interactive'));
    expect(docOf(result).nodes[1]?.planning).toBe('skip');
    expect(result.ok && result.value.warning).toBe('both sides set a value for a new issue, and the newer backlog sequence counts: the planning of PAN-2');
  });

  it('keeps a dependency removed and a gate withdrawn when upstream only received the earlier version', async () => {
    const received = sequence(5, { edges: [edge('PAN-1', 'PAN-2')], nodes: [node('PAN-1', 1), node('PAN-2', 2, { gate: 'ready' })] });
    const doc = docOf(await combine(sequence(0), sequence(10), received, [received]));
    expect(doc.edges).toEqual([]);
    expect(doc.nodes[1]?.gate).toBe('auto');
  });

  it('refuses dependencies of both sides that form a circle', async () => {
    const result = await combine(sequence(0), sequence(10, { edges: [edge('PAN-1', 'PAN-2')] }), sequence(5, { edges: [edge('PAN-2', 'PAN-1')] }));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('form a circle: PAN-1 → PAN-2 → PAN-1') });
  });

  it('says which new setting has no place, because the newer ranking lacks its issue', async () => {
    const result = await combine(sequence(0), sequence(10, { nodes: [node('PAN-1', 1)] }), sequence(5, edited));
    expect(result.ok && result.value.warning).toContain('the gate of PAN-2, the planning of PAN-2');
  });

  it('keeps a setting of the newer side for an issue that the older side does not rank', async () => {
    const newer = sequence(10, { nodes: [node('PAN-1', 1), node('PAN-3', 2, { planning: 'skip' })] });
    expect(await combine(sequence(0), newer, sequence(5))).toEqual({ ok: true, value: { text: newer } });
  });

  it('refuses a version that it cannot read', async () => {
    expect(await combine(sequence(0), 'pass 1\n', sequence(5))).toMatchObject({ ok: false, reason: expect.stringContaining('cannot be read') });
  });
});
