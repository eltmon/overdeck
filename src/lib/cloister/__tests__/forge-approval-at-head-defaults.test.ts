/**
 * Proves the *default* wiring of `readForgeApprovalAtHead` and
 * `defaultReadGitHubReviews` is strict (PAN-6694): with no `overdeckLogins`
 * or `readAuthorKinds` injected, a real caller still gets an outage instead
 * of a silent "not approved" when an identity read fails. Cases that inject
 * both would pass even if the defaults stayed non-strict (PAN-4066-era
 * behavior), so this file keeps them separate from
 * `forge-approval-at-head.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const forgeIdentity = vi.hoisted(() => ({ defaultOverdeckLogins: vi.fn() }));
vi.mock('../forge-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../forge-identity.js')>()),
  defaultOverdeckLogins: forgeIdentity.defaultOverdeckLogins,
}));

afterEach(() => {
  vi.doUnmock('../../github-quota/run-gh.js');
  vi.doUnmock('../review-order.js');
  vi.resetModules();
});

const HEAD = 'a7b64f7c0000000000000000000000000000abcd';

describe('readForgeApprovalAtHead default identity reader', () => {
  it('requires a complete read', async () => {
    const { OverdeckLoginsIncompleteError } = await import('../forge-identity.js');
    forgeIdentity.defaultOverdeckLogins.mockImplementation(async (options?: { requireComplete?: boolean }) => {
      if (options?.requireComplete) throw new OverdeckLoginsIncompleteError(['eltmon'], ['bot']);
      return ['eltmon'];
    });
    const { readForgeApprovalAtHead } = await import('../forge-approval-at-head.js');
    const atHead = async () => ({
      headRefOid: HEAD,
      reviews: [{
        state: 'APPROVED', commit: { oid: HEAD }, authorAssociation: 'CONTRIBUTOR',
        author: { login: 'overdeck-agent', __typename: 'Bot' },
      }],
    });
    const facts = {
      forge: 'github' as const,
      url: 'https://github.com/eltmon/overdeck/pull/3979',
      number: 3979,
      headSha: HEAD,
    };
    const read = await readForgeApprovalAtHead(facts, atHead);
    expect(read.kind).toBe('unavailable');
    expect(forgeIdentity.defaultOverdeckLogins).toHaveBeenCalledWith({ requireComplete: true });
  });
});

describe('defaultReadGitHubReviews', () => {
  it('rejects when the author-type read fails', async () => {
    vi.doMock('../../github-quota/run-gh.js', () => ({
      runGh: vi.fn(async () => ({
        stdout: JSON.stringify({
          headRefOid: HEAD,
          reviews: [{
            id: 'R1', state: 'APPROVED', authorAssociation: 'CONTRIBUTOR',
            author: { login: 'overdeck-agent' }, commit: { oid: HEAD },
          }],
        }),
      })),
    }));
    vi.doMock('../review-order.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../review-order.js')>()),
      readReviewDatabaseIds: vi.fn(async () => new Map()),
    }));
    const { defaultReadGitHubReviews } = await import('../forge-approval-at-head.js');
    await expect(defaultReadGitHubReviews('eltmon/overdeck', 3979, async () => { throw new Error('graphql 502'); }))
      .rejects.toThrow('graphql 502');

    const read = await defaultReadGitHubReviews(
      'eltmon/overdeck',
      3979,
      async () => new Map([['R1', { login: 'overdeck-agent', __typename: 'Bot' }]]),
    );
    expect(read.reviews?.[0]?.author?.__typename).toBe('Bot');
  });
});
