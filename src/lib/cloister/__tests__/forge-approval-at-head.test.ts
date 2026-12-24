/**
 * `readForgeApprovalAtHead` tells an outage (the reviews read, the
 * author-type read, or Overdeck's own identity read failed) apart from an
 * unproven or settled verdict (PAN-6694). `forgeApprovalAtHead` is its
 * `boolean | undefined` projection for callers that predate this distinction.
 */
import { describe, expect, it, vi } from 'vitest';

import { OverdeckLoginsIncompleteError, withAuthorKinds } from '../forge-identity.js';
import {
  forgeApprovalAtHead,
  readForgeApprovalAtHead,
  type GitHubReviewRecord,
} from '../forge-approval-at-head.js';

const HEAD = 'a7b64f7c0000000000000000000000000000abcd';
const OLDER = '1c36f7db9148c7dd9da6d43cf9884d959e433307';

const facts = {
  forge: 'github' as const,
  url: 'https://github.com/eltmon/overdeck/pull/3979',
  number: 3979,
  headSha: HEAD,
};

type Review = GitHubReviewRecord & { state: string; commit: { oid: string } };
const atHead = (reviews: Review[]) =>
  async () => ({
    headRefOid: HEAD,
    reviews: reviews.map((review) => ({ author: { login: 'eltmon' }, authorAssociation: 'OWNER', ...review })),
  });

const botApproval = (__typename?: string): Review => ({
  state: 'APPROVED',
  submittedAt: '2026-09-21T00:38:46Z',
  authorAssociation: 'CONTRIBUTOR',
  author: { login: 'overdeck-agent', ...(__typename ? { __typename } : {}) },
  commit: { oid: HEAD },
});
const liveLogins = async () => ['eltmon', 'overdeck-agent[bot]'];
const noLogins = async () => [] as string[];

describe('readForgeApprovalAtHead', () => {
  it('says since when the head is approved without a gap (PAN-7368)', async () => {
    const review = (databaseId: number, state: string, login: string, oid = HEAD): Review => ({ databaseId, state, author: { login }, submittedAt: `2026-12-24T12:0${databaseId}:00Z`, commit: { oid } });
    const since = async (...reviews: Review[]) => ((await readForgeApprovalAtHead(facts, atHead(reviews), noLogins)) as { at?: string | null }).at;
    const at = (minute: number) => `2026-12-24T12:0${minute}:00Z`;
    expect(await since(review(1, 'APPROVED', 'a'))).toBe(at(1));
    // Another approval, or the same one again, changes nothing.
    expect(await since(review(1, 'APPROVED', 'a'), review(2, 'APPROVED', 'b'), review(3, 'APPROVED', 'a'))).toBe(at(1));
    // A dismissed approval, and a change request that its author took back, are gaps.
    expect(await since(review(1, 'DISMISSED', 'a'), review(2, 'APPROVED', 'a'))).toBe(at(2));
    expect(await since(review(1, 'APPROVED', 'a'), review(2, 'CHANGES_REQUESTED', 'b'), review(3, 'APPROVED', 'b'))).toBe(at(3));
    // The usual rework: rejected at an older head, approved at this one.
    expect(await since(review(1, 'CHANGES_REQUESTED', 'a', OLDER), review(4, 'APPROVED', 'a'))).toBe(at(4));
  });

  it('is unavailable when the reviews read throws', async () => {
    const read = await readForgeApprovalAtHead(facts, async () => { throw new Error('gh: HTTP 502'); }, noLogins);
    expect(read.kind).toBe('unavailable');
    expect((read as { error: string }).error).toContain('GitHub reviews read failed for eltmon/overdeck#3979');
    expect((read as { error: string }).error).toContain('HTTP 502');
  });

  it('is unavailable when the identity read throws a plain error', async () => {
    const read = await readForgeApprovalAtHead(
      facts,
      atHead([botApproval('Bot')]),
      async () => { throw new Error('rate limited'); },
    );
    expect(read.kind).toBe('unavailable');
    expect((read as { error: string }).error).toContain('identities');
  });

  it('is unavailable when an OWNER approval sits beside a bot review and the bot identity is missing', async () => {
    const reviews: Review[] = [
      { state: 'APPROVED', commit: { oid: HEAD }, author: { login: 'eltmon' }, authorAssociation: 'OWNER' },
      {
        state: 'CHANGES_REQUESTED', commit: { oid: HEAD }, authorAssociation: 'CONTRIBUTOR',
        author: { login: 'overdeck-agent', __typename: 'Bot' },
      },
    ];
    const read = await readForgeApprovalAtHead(
      facts,
      atHead(reviews),
      async () => { throw new OverdeckLoginsIncompleteError(['eltmon'], ['bot']); },
    );
    expect(read.kind).toBe('unavailable');
    expect(await forgeApprovalAtHead(
      facts,
      atHead(reviews),
      async () => { throw new OverdeckLoginsIncompleteError(['eltmon'], ['bot']); },
    )).toBeUndefined();
  });

  it('judges with the partial logins when only an identity no review needs is missing', async () => {
    const read = await readForgeApprovalAtHead(
      facts,
      atHead([botApproval('Bot')]),
      async () => { throw new OverdeckLoginsIncompleteError(['overdeck-agent[bot]'], ['user']); },
    );
    expect(read.kind).toBe('approved');
  });

  it('is unavailable when a strict author-type read fails', async () => {
    const readReviews = async () => ({
      headRefOid: HEAD,
      reviews: await withAuthorKinds(
        [{ id: 'R1', state: 'APPROVED', authorAssociation: 'CONTRIBUTOR', author: { login: 'overdeck-agent' }, commit: { oid: HEAD } }],
        () => true,
        async () => { throw new Error('graphql 502'); },
        { strict: true },
      ),
    });
    const read = await readForgeApprovalAtHead(facts, readReviews, liveLogins);
    expect(read.kind).toBe('unavailable');
    expect((read as { error: string }).error).toContain('graphql 502');
  });

  it('is unproven when the head moved, not GitHub, or no head', async () => {
    expect((await readForgeApprovalAtHead({ ...facts, headSha: OLDER }, atHead([
      { state: 'APPROVED', commit: { oid: OLDER } } as Review,
    ]), noLogins)).kind).toBe('unproven');
    expect((await readForgeApprovalAtHead({ ...facts, forge: 'gitlab' }, atHead([]), noLogins)).kind).toBe('unproven');
    expect((await readForgeApprovalAtHead({ ...facts, headSha: null }, atHead([]), noLogins)).kind).toBe('unproven');
  });

  it('is not-approved when the reviews were read and none approves the head', async () => {
    expect((await readForgeApprovalAtHead(facts, atHead([]), noLogins)).kind).toBe('not-approved');
  });

  it('is approved for a trusted bot review of the head', async () => {
    expect((await readForgeApprovalAtHead(facts, atHead([botApproval('Bot')]), liveLogins)).kind).toBe('approved');
  });

  it('maps unavailable to undefined, not false', async () => {
    const result = await forgeApprovalAtHead(
      facts,
      atHead([botApproval('Bot')]),
      async () => { throw new Error('rate limited'); },
    );
    expect(result).toBeUndefined();
  });
});
