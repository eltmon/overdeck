import { describe, expect, it } from 'vitest';
import type { DerivedIssueState } from '../../../../types';
import { bucketFeaturePhase, groupPipelineEntries } from '../../../CommandDeck/pipeline-helpers';
import type { ProjectFeature } from '../../../CommandDeck/ProjectTree/ProjectNode';
import { withRunningIssues } from '../runningIssues';
import { LIVE_DERIVED, LIVE_FEATURE } from './liveShapes';

const input = (derivedById: Record<string, DerivedIssueState>) => ({
  derivedById, belongs: (id: string) => id.startsWith('A-'), titleOf: (id: string) => (id === 'A-1' ? 'First' : undefined), projectName: 'demo',
});
const entry = (feature: ProjectFeature, derived?: DerivedIssueState) => ({ feature, derived, phase: bucketFeaturePhase(feature, derived) });

describe('withRunningIssues', () => {
  it('adds every running issue of the project the feature list lacks, and nothing else', () => {
    const found = withRunningIssues([], input(LIVE_DERIVED));
    expect(found.map((item) => [item.feature.issueId, item.feature.title])).toEqual([['A-1', 'First'], ['A-2', 'A-2'], ['A-3', 'A-3'], ['A-4', 'A-4']]);
    const lanes = groupPipelineEntries(found, { agentsPending: true });
    expect(lanes.map((lane) => [lane.key, lane.entries.map((item) => item.feature.issueId)])).toEqual([
      ['building', ['A-1']], ['review', ['A-2', 'A-3']], ['ready', ['A-4']],
    ]);
  });

  it('keeps the feature when there is one, whatever the case of its id', () => {
    const feature = { ...LIVE_FEATURE, issueId: 'a-2' };
    const found = withRunningIssues([entry(feature, LIVE_DERIVED['A-2'])], input({ 'A-2': LIVE_DERIVED['A-2']! }));
    expect(found).toHaveLength(1);
    expect(found[0]!.feature).toBe(feature);
  });
});
