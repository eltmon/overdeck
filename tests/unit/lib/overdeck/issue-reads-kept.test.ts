/** PAN-7251: `GET /api/issues/resource-allocated` gives rows from before the server's start only when asked for them. */
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/dashboard/server/services/resource-discovery.js', () => ({
  getCachedResourceAllocatedIssues: async (withKept = false) => withKept ? [{ issueId: 'PAN-1', kept: true }] : [],
  getResourceScan: (withKept = false) => ({ complete: false, projects: { a: { state: 'waiting', scannedAt: null, ...(withKept ? { keptAt: 't' } : {}) } } }),
  getResourceDetailIdentifiers: vi.fn(),
  sanitizeResourceAllocatedIssues: (issues: unknown) => issues,
}));

import { getResourceAllocatedIssues } from '../../../../src/lib/overdeck/issue-reads.js';

const answer = async (...args: [boolean?, boolean?]) => {
  const response = await Effect.runPromise(getResourceAllocatedIssues(...args)) as unknown as { body: { body: Uint8Array } };
  return JSON.parse(new TextDecoder().decode(response.body.body)) as unknown;
};

describe('getResourceAllocatedIssues', () => {
  it('gives a tab from before the update, which sends `scan=1` alone, the scan state without old rows', async () => {
    expect(await answer(true)).toEqual({ issues: [], scan: { complete: false, projects: { a: { state: 'waiting', scannedAt: null } } } });
  });

  it('gives the plain list without old rows to every other reader', async () => {
    expect(await answer()).toEqual([]);
    expect(await answer(false, true)).toEqual([]);
  });

  it('gives old rows, marked, and their time to a page that asks for them', async () => {
    expect(await answer(true, true)).toEqual({ issues: [{ issueId: 'PAN-1', kept: true }], scan: { complete: false, projects: { a: { state: 'waiting', scannedAt: null, keptAt: 't' } } } });
  });
});
