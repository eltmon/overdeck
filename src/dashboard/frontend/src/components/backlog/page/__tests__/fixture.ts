import type { PipelineState, SequenceNode, SequenceResponse } from '../../sequence';

export const PICKABLE: PipelineState = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto', epic: false,
};

export function node(issueId: string, extra: Partial<Omit<SequenceNode, 'state'>> & { state?: Partial<PipelineState> } = {}): SequenceNode {
  const number = Number(issueId.split('-')[1]);
  return {
    issueId, title: `Title ${issueId}`, rank: number, place: number, line: null, wait: null, frees: [], blockers: [], heldZones: [],
    size: 'M', importance: 'medium', score: 50, condition: 'ok', dependsOn: [], zones: [], effectiveZones: [], suggestedZones: [],
    why: `Why ${issueId}.`, gate: 'auto', planning: 'auto', inPipeline: false,
    ...extra,
    state: { ...PICKABLE, ...extra.state },
  };
}

type Edge = SequenceResponse['edges'][number];
export const needs = (from: string, to: string, extra: Partial<Edge> = {}): Edge => ({ from, to, type: 'unblocks', source: 'github-ref', confidence: 1, ...extra });
export const guess = (from: string, to: string, confidence = 0.5): Edge => needs(from, to, { source: 'ai-inferred', confidence });
export const child = (epic: string, issue: string): Edge => ({ from: epic, to: issue, type: 'contains', source: 'github-ref', confidence: 1 });
export const inZones = (...zones: string[]) => ({ effectiveZones: zones.map((zone) => ({ zone, source: 'plan' })) });
export const ZONES = ['map', 'nav'].map((id) => ({ id, title: `Area ${id}`, paths: [`app/${id}/**`], source: 'operator' as const }));
