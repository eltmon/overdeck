/**
 * Proves the *default* wiring of `readForgeApprovalAtHead` is strict (PAN-6694):
 * with no `overdeckLogins` injected, a real caller still gets an outage instead
 * of a silent "not approved" when the identity read fails. Cases that inject
 * them would pass even if the default stayed non-strict, so this file keeps
 * them separate from `forge-approval-at-head.test.ts`. The reviews read itself
 * is in `forge-approval-one-question.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const forgeIdentity = vi.hoisted(() => ({ defaultOverdeckLogins: vi.fn() }));
vi.mock('../forge-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../forge-identity.js')>()),
  defaultOverdeckLogins: forgeIdentity.defaultOverdeckLogins,
}));

afterEach(() => { vi.resetModules(); });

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
