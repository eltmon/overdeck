import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

const rawRequest = vi.fn();
vi.mock('@linear/sdk', () => ({ LinearClient: class { client = { rawRequest }; } }));

import { LinearTracker } from '../linear.js';

const node = (identifier: string) => ({ id: identifier, identifier, title: identifier, url: '', createdAt: '', updatedAt: '', state: { type: 'completed', name: 'Done' }, labels: { nodes: [] } });

describe('LinearTracker.getIssuesByRef (PAN-7396)', () => {
  it('reads 50 issues in a request, by team and number, and leaves out unknown ones', async () => {
    rawRequest.mockReset()
      .mockResolvedValueOnce({ data: { issues: { nodes: [node('MIN-1'), node('ABC-2')] } } })
      .mockResolvedValueOnce({ data: { issues: { nodes: [] } } });
    const refs = ['min-1', 'ABC-2', 'MIN-3', ...Array.from({ length: 48 }, (_, i) => `MIN-${i + 10}`)];

    const found = await Effect.runPromise(new LinearTracker('key').getIssuesByRef(refs));

    expect(rawRequest).toHaveBeenCalledTimes(2);
    expect(rawRequest.mock.calls[0]![1].filter.or).toEqual([
      { team: { key: { eq: 'MIN' } }, number: { in: expect.arrayContaining([1, 3, 10]) } },
      { team: { key: { eq: 'ABC' } }, number: { in: [2] } },
    ]);
    expect([...found.keys()]).toEqual(['MIN-1', 'ABC-2']);
    expect(found.get('MIN-1')).toMatchObject({ state: 'closed' });
  });

  it('fails when Linear does not answer, and does not call the issues missing', async () => {
    rawRequest.mockReset().mockRejectedValue(new TypeError('fetch failed'));
    await expect(Effect.runPromise(new LinearTracker('key').getIssuesByRef(['MIN-1']))).rejects.toMatchObject({ _tag: 'LinearApiError' });
  });
});
