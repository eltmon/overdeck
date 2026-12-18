/**
 * PAN-6710: an identity-read outage makes a verdict marker unknown, not
 * untrusted. `gitHubPrFacts` reads the marker author's account type, Overdeck's
 * logins and the App's bot login; when one of them fails and a judged marker
 * hinges on it, the facts carry `error`, so the ready set and the merge gate
 * hold instead of reading "not approved". Every forge read is injected or
 * mocked; nothing here runs `gh`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../github-app-installations.js', () => ({
  appCoversRepo: async () => true,
}));

// The production identity reader, without `gh`: `defaultOverdeckLogins` is
// stubbed so a test can make it partial. The real error class is kept, so
// `instanceof` in pr-facts still matches.
vi.mock('../forge-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../forge-identity.js')>()),
  defaultOverdeckLogins: vi.fn(),
}));

import { OverdeckLoginsIncompleteError, defaultOverdeckLogins, type ForgeAuthor } from '../forge-identity.js';
import { evaluateMergeReadiness, getPrFacts, resetPrFactsCache, type PrFactsDeps } from '../pr-facts.js';
import { readGitHubMemberReadyFacts } from '../github-member-pr-facts.js';
import { listReadyIssuesForProject, ReadySetUnavailableError, _resetReadySetCacheForTests } from '../../overdeck/ready-set.js';
import type { IssuePullRequestData } from '../../overdeck/pull-requests.js';
import type { GhPrRow } from '../../overdeck/pr-listing.js';

const HEAD = 'a7b64f7c0000000000000000000000000000abcd';
const HEAD_AT = '2026-12-18T10:00:00Z';
const URL = 'https://github.com/eltmon/overdeck/pull/6710';
const BOT = 'overdeck-agent[bot]';
const APPROVE = `<!-- overdeck-verdict: APPROVED sha=${HEAD} -->\n\nreview verdict: passed`;
const BOT_KIND: Record<string, ForgeAuthor> = { IC_bot: { __typename: 'Bot', login: 'overdeck-agent' } };

const loginsMock = vi.mocked(defaultOverdeckLogins);

function prFixture(overrides: Partial<IssuePullRequestData> = {}): IssuePullRequestData {
  return {
    number: 6710,
    title: 'PAN-6710',
    url: URL,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'feature/pan-6710',
    headRefOid: HEAD,
    author: { login: 'eltmon' },
    createdAt: '2026-12-18T09:00:00Z',
    updatedAt: HEAD_AT,
    reviewDecision: null,
    reviewRequests: [],
    statusCheckRollup: [],
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    files: [],
    labels: [],
    mergeable: 'MERGEABLE',
    body: '',
    commits: [{ oid: HEAD, committedDate: HEAD_AT }],
    ...overrides,
  };
}

// Live-shaped: `gh pr view` reports the App's bot as `overdeck-agent`, CONTRIBUTOR.
const botComment = (body: string) => ({
  id: 'IC_bot', author: { login: 'overdeck-agent' }, authorAssociation: 'CONTRIBUTOR', body, createdAt: '2026-12-18T10:05:00Z',
});

const authorKinds = (kinds: Record<string, ForgeAuthor>) =>
  async (ids: readonly string[]) => new Map(ids.filter((id) => kinds[id]).map((id) => [id, kinds[id]!]));

async function factsFor(pr: IssuePullRequestData, deps: PrFactsDeps = {}) {
  resetPrFactsCache();
  return getPrFacts('PAN-6710', {
    fetchGitHubPr: async () => ({ issueId: 'PAN-6710', pr }),
    appBotLogin: async () => BOT,
    readAuthorKinds: authorKinds(BOT_KIND),
    ...deps,
  });
}

beforeEach(() => {
  loginsMock.mockReset();
  loginsMock.mockImplementation(async (options?: { requireComplete?: boolean }) => {
    if (options?.requireComplete) throw new OverdeckLoginsIncompleteError(['eltmon'], ['bot']);
    return ['eltmon'];
  });
});

describe('getPrFacts — an identity outage leaves a bot marker unknown (PAN-6710)', () => {
  it('a partial default logins read missing the bot makes the bot APPROVED marker unknown', async () => {
    const facts = await factsFor(prFixture({ comments: [botComment(APPROVE)] }));
    expect(loginsMock).toHaveBeenCalledWith({ requireComplete: true });
    expect(facts.approved).toBe(false);
    expect(facts.error).toContain('missing: bot');
    expect(facts.verdictUnknown).toBe(true);
    expect(evaluateMergeReadiness(facts, { requireApprovalAtHead: true })).toEqual({ ready: false, reason: facts.error });
  });

  it('judges with the partial logins when only an identity no marker needs is missing', async () => {
    loginsMock.mockImplementation(async (options?: { requireComplete?: boolean }) => {
      if (options?.requireComplete) throw new OverdeckLoginsIncompleteError([BOT], ['user']);
      return [BOT];
    });
    const facts = await factsFor(prFixture({ comments: [botComment(APPROVE)] }));
    expect(facts.error).toBeUndefined();
    expect(facts.approved).toBe(true);
    expect(facts.approvedAtHead).toBe(true);
  });

  it('an injected logins reader that throws makes a typed marker author unknown', async () => {
    const facts = await factsFor(prFixture({ comments: [botComment(APPROVE)] }), {
      overdeckLogins: async () => { throw new Error('gh: 502'); },
    });
    expect(facts.approved).toBe(false);
    expect(facts.error).toContain('gh: 502');
  });

  it('an unreadable App bot login makes a bot-typed APPROVED marker unknown', async () => {
    const facts = await factsFor(prFixture({ comments: [botComment(APPROVE)] }), {
      overdeckLogins: async () => ['eltmon', BOT],
      appBotLogin: async () => { throw new Error('App slug unreadable'); },
    });
    expect(facts.approved).toBe(false);
    expect(facts.error).toContain('App slug unreadable');
  });

  it('a failed author-type read makes a bot CHANGES_REQUESTED marker unknown too', async () => {
    const facts = await factsFor(prFixture({ comments: [botComment('<!-- overdeck-verdict: CHANGES_REQUESTED -->')] }), {
      overdeckLogins: async () => ['eltmon', BOT],
      readAuthorKinds: async () => { throw new Error('graphql 502'); },
    });
    expect(facts.changesRequested).toBe(false);
    expect(facts.error).toContain('graphql 502');
  });

  it('sets no error when the forge decided, so the marker is not consulted', async () => {
    const facts = await factsFor(prFixture({ reviewDecision: 'APPROVED', comments: [botComment(APPROVE)] }), {
      readAuthorKinds: async () => { throw new Error('graphql 502'); },
    });
    expect(facts.error).toBeUndefined();
    expect(facts.approved).toBe(true);
  });

  it('still sets an error for a bot UAT marker when the forge decided', async () => {
    const facts = await factsFor(prFixture({
      reviewDecision: 'APPROVED',
      comments: [botComment(`UAT passed\n<!-- overdeck-uat: passed sha=${HEAD} -->`)],
    }), { readAuthorKinds: async () => { throw new Error('graphql 502'); } });
    expect(facts.error).toContain('graphql 502');
  });

  it('sets no error on a merged PR', async () => {
    const facts = await factsFor(prFixture({ state: 'MERGED', comments: [botComment(APPROVE)] }));
    expect(facts.merged).toBe(true);
    expect(facts.error).toBeUndefined();
  });
});

describe('the ready set holds on an identity outage (PAN-6710, rule C3)', () => {
  it('throws ReadySetUnavailableError instead of dropping a bot-approved PR', async () => {
    _resetReadySetCacheForTests();
    const row: GhPrRow = {
      number: 6710, url: URL, state: 'OPEN', title: 'PR 6710', headRefName: 'feature/pan-6710', headRefOid: HEAD,
      isDraft: false, mergeable: 'MERGEABLE', reviewDecision: '', mergedAt: null,
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    };
    const standingApproval = vi.fn(async () => true);
    await expect(listReadyIssuesForProject('/repos/overdeck', {
      projectConfig: () => null,
      forgeOf: () => 'github',
      listPullRequests: async () => [row],
      githubPrFacts: (issueId) => readGitHubMemberReadyFacts(issueId, URL, {
        fetchPr: async () => ({ issueId, pr: prFixture({ comments: [botComment(APPROVE)] }) }),
        appBotLogin: async () => BOT,
        readAuthorKinds: async () => { throw new Error('graphql 502'); },
        standingApproval,
      }),
    })).rejects.toBeInstanceOf(ReadySetUnavailableError);
    expect(standingApproval).not.toHaveBeenCalled();
  });

  it('keeps no unknown answer: the next tick reads again and admits the PR once the identity reads', async () => {
    _resetReadySetCacheForTests();
    const row: GhPrRow = {
      number: 6710, url: URL, state: 'OPEN', title: 'PR 6710', headRefName: 'feature/pan-6710', headRefOid: HEAD,
      isDraft: false, mergeable: 'MERGEABLE', reviewDecision: '', mergedAt: null,
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    };
    let outage = true;
    const green = [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }];
    const fetchPr = vi.fn(async (issueId: string) => ({ issueId, pr: prFixture({ comments: [botComment(APPROVE)], statusCheckRollup: green }) }));
    const deps = {
      projectConfig: () => null,
      forgeOf: () => 'github' as const,
      listPullRequests: async () => [row],
      githubPrFacts: (issueId: string) => readGitHubMemberReadyFacts(issueId, URL, {
        fetchPr,
        appBotLogin: async () => BOT,
        overdeckLogins: async () => ['eltmon', BOT],
        readAuthorKinds: async (ids: readonly string[]) => {
          if (outage) throw new Error('graphql 502');
          return authorKinds(BOT_KIND)(ids);
        },
      }),
    };
    await expect(listReadyIssuesForProject('/repos/overdeck', deps)).rejects.toBeInstanceOf(ReadySetUnavailableError);
    outage = false;
    await expect(listReadyIssuesForProject('/repos/overdeck', deps)).resolves.toEqual([{ issueId: 'PAN-6710', title: 'PR 6710', pr: 6710 }]);
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });
});
