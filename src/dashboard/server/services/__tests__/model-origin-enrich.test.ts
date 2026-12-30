/** PAN-8154: the split shown for a review node is the one of the issue's project. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelOriginData } from '../../../../lib/config-yaml.js';

const mocks = vi.hoisted(() => ({ loadConfigSync: vi.fn(), issueReviewConfig: vi.fn() }));

vi.mock('../../../../lib/agents.js', () => ({ getAgentState: () => null }));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/config-yaml.js')>(),
  loadConfigSync: mocks.loadConfigSync,
}));
vi.mock('../../../../lib/cloister/review-settings.js', () => ({ issueReviewConfig: mocks.issueReviewConfig }));

const { enrichSessionsWithModelOrigin } = await import('../model-origin-enrich.js');

const split = (...models: string[]) => models.map((model) => ({ model, weight: 50 }));
const sections = (): Array<{ type: string; sessionId: string; modelOrigin?: ModelOriginData }> => [
  { type: 'review', sessionId: 'agent-pan-1-review' },
  { type: 'work', sessionId: 'agent-pan-1' },
];
const shown = (origin?: ModelOriginData) => origin?.distribution.map((entry) => entry.model);

beforeEach(() => {
  mocks.loadConfigSync.mockReturnValue({ config: { roles: { review: { model: 'claude-opus-5-5' }, work: { model: split('claude-opus-5-5', 'claude-sonnet-5') } } } });
  mocks.issueReviewConfig.mockReturnValue({ roles: { review: { model: split('claude-opus-4-8', 'claude-sonnet-4-6') }, work: { model: 'claude-haiku-4-5' } } });
});

describe('enrichSessionsWithModelOrigin', () => {
  it("shows the project's split for a review node", () => {
    const [review, work] = sections();
    enrichSessionsWithModelOrigin([review!, work!], 'PAN-1');

    expect(mocks.issueReviewConfig).toHaveBeenCalledWith('PAN-1');
    expect(shown(review!.modelOrigin)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    expect(shown(work!.modelOrigin)).toEqual(['claude-opus-5-5', 'claude-sonnet-5']);
  });

  it('keeps the other nodes when the project config is invalid', () => {
    mocks.issueReviewConfig.mockImplementation(() => { throw new Error('invalid'); });
    const [review, work] = sections();
    enrichSessionsWithModelOrigin([review!, work!], 'PAN-1');

    expect(review!.modelOrigin).toBeUndefined();
    expect(shown(work!.modelOrigin)).toHaveLength(2);
  });
});
