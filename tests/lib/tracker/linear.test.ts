import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';
import { LinearTracker } from '../../../src/lib/tracker/linear.js';
import { TrackerAuthError, IssueNotFoundError } from '../../../src/lib/tracker/interface.js';

function isEffectValue(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  for (const key of Object.getOwnPropertyNames(v)) {
    if (key.startsWith('~effect/Effect/')) return true;
  }
  return false;
}
function wrap<T extends object>(t: T): any {
  return new Proxy(t, {
    get(target, prop) {
      const value = (target as any)[prop];
      if (typeof value !== 'function') return value;
      return (...args: any[]) => {
        const result = value.apply(target, args);
        if (isEffectValue(result)) {
          return Effect.runPromise(result as any).catch((err) => {
            if (err && typeof err === 'object' && 'cause' in err && err.cause) {
              const cause = (err as any).cause;
              if (cause && typeof cause === 'object' && '_tag' in cause) throw cause;
            }
            throw err;
          });
        }
        return result;
      };
    },
  });
}

/**
 * PAN-6442: getIssue is one raw GraphQL request with state, assignee and labels
 * inlined; answer it with `issue` (null for a missing issue).
 */
function answerGetIssue(mockClient: any, issue: Record<string, unknown> | null): ReturnType<typeof vi.fn> {
  const rawRequest = vi.fn().mockResolvedValue({ data: { issue } });
  mockClient.client = { rawRequest };
  return rawRequest;
}

function issueNode(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'issue-uuid', identifier: 'MIN-1', title: 'Test', description: '', url: 'https://linear.app',
    priority: 3, dueDate: null, createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-02T00:00:00.000Z',
    state: { type: 'backlog' }, assignee: null, labels: { nodes: [] },
    ...overrides,
  };
}

// Mock the Linear SDK
vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () { return {
    issues: vi.fn(),
    issue: vi.fn(),
    updateIssue: vi.fn(),
    createIssue: vi.fn(),
    createComment: vi.fn(),
    createAttachment: vi.fn(),
    teams: vi.fn(),
    searchIssues: vi.fn(),
  }; }),
}));

describe('LinearTracker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('should throw TrackerAuthError when API key is missing', () => {
      expect(() => new LinearTracker('')).toThrow(TrackerAuthError);
      expect(() => new LinearTracker('')).toThrow('API key is required');
    });

    it('should create tracker with valid API key', () => {
      const constructorTracker = new LinearTracker('test-api-key');
      expect(constructorTracker.name).toBe('linear');
    });

    it('should accept optional team parameter', () => {
      const constructorTracker = new LinearTracker('test-api-key', { team: 'MIN' });
      expect(constructorTracker.name).toBe('linear');
    });
  });

  describe('listIssues', () => {
    it('should return normalized issues from one inlined-relations request (no lazy loads, PAN-2880)', async () => {
      const rawRequest = vi.fn().mockResolvedValue({
        data: {
          issues: {
            nodes: [{
              id: 'issue-123',
              identifier: 'MIN-42',
              title: 'Test Issue',
              description: 'Test description',
              url: 'https://linear.app/issue/MIN-42',
              priority: 2,
              dueDate: '2024-12-31',
              createdAt: '2024-01-01T00:00:00.000Z',
              updatedAt: '2024-01-02T00:00:00.000Z',
              state: { type: 'started' },
              assignee: { name: 'John Doe' },
              labels: { nodes: [{ name: 'bug' }, { name: 'urgent' }] },
            }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = { client: { rawRequest } };

      const issues = await tracker.listIssues();

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        id: 'issue-123',
        ref: 'MIN-42',
        title: 'Test Issue',
        description: 'Test description',
        state: 'in_progress',
        labels: ['bug', 'urgent'],
        assignee: 'John Doe',
        tracker: 'linear',
        priority: 2,
      });
      // The whole point: one request for the page, zero per-issue relation loads.
      expect(rawRequest).toHaveBeenCalledOnce();
    });

    it('should apply filters correctly', async () => {
      const rawRequest = vi.fn().mockResolvedValue({
        data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = { client: { rawRequest } };

      await tracker.listIssues({
        team: 'MIN',
        state: 'open',
        labels: ['bug'],
        assignee: 'John',
        limit: 25,
      });

      expect(rawRequest).toHaveBeenCalledWith(expect.stringContaining('issues(filter: $filter'), {
        first: 25,
        after: null,
        filter: expect.objectContaining({
          team: { key: { eq: 'MIN' } },
          state: { type: { eq: 'unstarted' } },
          labels: { name: { in: ['bug'] } },
          assignee: { name: { containsIgnoreCase: 'John' } },
        }),
      });
    });

    it('should fetch every page when no result limit is requested', async () => {
      const issue = (identifier: string) => ({
        id: identifier,
        identifier,
        title: identifier,
        description: '',
        url: `https://linear.app/issue/${identifier}`,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-02T00:00:00.000Z',
        state: { type: 'started' },
        assignee: null,
        labels: { nodes: [] },
      });
      const rawRequest = vi.fn()
        .mockResolvedValueOnce({
          data: { issues: { nodes: [issue('MIN-1')], pageInfo: { hasNextPage: true, endCursor: 'cursor-1' } } },
        })
        .mockResolvedValueOnce({
          data: { issues: { nodes: [issue('MIN-2')], pageInfo: { hasNextPage: false, endCursor: null } } },
        });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = { client: { rawRequest } };

      await expect(tracker.listIssues({ team: 'MIN', includeClosed: true }))
        .resolves.toHaveLength(2);
      expect(rawRequest).toHaveBeenCalledTimes(2);
      expect(rawRequest).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ after: 'cursor-1' }));
    });
  });

  describe('getIssue', () => {
    it('should get issue by UUID', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      answerGetIssue(mockClient, issueNode({
        id: '550e8400-e29b-41d4-a716-446655440000', identifier: 'MIN-42', title: 'Test Issue',
        description: 'Description', url: 'https://linear.app/issue/MIN-42', state: { type: 'backlog' },
      }));

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      const issue = await tracker.getIssue('550e8400-e29b-41d4-a716-446655440000');

      expect(issue.ref).toBe('MIN-42');
      expect(issue.state).toBe('open');
    });

    it('should get issue by identifier', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      const rawRequest = answerGetIssue(mockClient, issueNode({
        identifier: 'MIN-630', title: 'Issue by Identifier', url: 'https://linear.app/issue/MIN-630',
        priority: 1, state: { type: 'completed' },
      }));

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      const issue = await tracker.getIssue('MIN-630');

      // Identifiers resolve through issue(id), not searchIssues (PAN-3337);
      // PAN-6442: in one raw request.
      expect(rawRequest).toHaveBeenCalledTimes(1);
      expect(rawRequest).toHaveBeenCalledWith(expect.any(String), { id: 'MIN-630' });
      expect(mockClient.searchIssues).not.toHaveBeenCalled();
      expect(issue.ref).toBe('MIN-630');
      expect(issue.state).toBe('closed');
    });

    it('should throw IssueNotFoundError for non-existent issue', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      answerGetIssue(mockClient, null);

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      await expect(tracker.getIssue('MIN-999')).rejects.toThrow(IssueNotFoundError);
    });

    // PAN-7108 (honest-tracker-rows, review blocker 1): the backfill path reads
    // this rawState to show the tracker's own status instead of Overdeck's own.
    it('carries the state\'s real name through as rawState', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      answerGetIssue(mockClient, issueNode({
        identifier: 'MIN-630', state: { type: 'started', name: 'QA' },
      }));

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      const issue = await tracker.getIssue('MIN-630');

      expect(issue.rawState).toBe('QA');
    });

    it('omits rawState when the state has no name', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      answerGetIssue(mockClient, issueNode({ identifier: 'MIN-630', state: { type: 'started' } }));

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      const issue = await tracker.getIssue('MIN-630');

      expect(issue).not.toHaveProperty('rawState');
    });
  });

  describe('createIssue', () => {
    it('should create issue with required fields', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      (mockClient.teams as any).mockResolvedValue({
        nodes: [{ id: 'team-uuid', key: 'MIN' }],
      });

      const mockState = { type: 'backlog' };
      const createdIssue = {
        id: 'new-issue-uuid',
        identifier: 'MIN-100',
        title: 'New Issue',
        description: 'New description',
        url: 'https://linear.app/issue/MIN-100',
        priority: 3,
        dueDate: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        state: Promise.resolve(mockState),
        assignee: Promise.resolve(null),
        labels: () => Promise.resolve({ nodes: [] }),
      };

      (mockClient.createIssue as any).mockResolvedValue({
        issue: Promise.resolve(createdIssue),
      });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      const issue = await tracker.createIssue({
        title: 'New Issue',
        description: 'New description',
        team: 'MIN',
      });

      expect(mockClient.createIssue).toHaveBeenCalledWith({
        teamId: 'team-uuid',
        title: 'New Issue',
        description: 'New description',
        priority: undefined,
        dueDate: undefined,
      });
      expect(issue.ref).toBe('MIN-100');
    });

    it('should throw error when team is missing', async () => {
      const tracker: any = wrap(new LinearTracker('test-api-key'));

      await expect(
        tracker.createIssue({ title: 'No Team Issue' })
      ).rejects.toMatchObject({ operation: 'createIssue:lookupTeam', message: expect.stringContaining('Team is required') });
    });

    it('should throw error when team not found', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      (mockClient.teams as any).mockResolvedValue({ nodes: [] });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      await expect(
        tracker.createIssue({ title: 'Issue', team: 'INVALID' })
      ).rejects.toMatchObject({ operation: 'createIssue:lookupTeam', message: 'Team not found: INVALID' });
    });
  });

  describe('addComment', () => {
    it('should add comment to issue', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      const mockComment = {
        id: 'comment-uuid',
        body: 'Test comment',
        createdAt: new Date('2024-01-15'),
        updatedAt: new Date('2024-01-15'),
      };

      (mockClient.createComment as any).mockResolvedValue({
        comment: Promise.resolve(mockComment),
      });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      const comment = await tracker.addComment('issue-uuid', 'Test comment');

      expect(mockClient.createComment).toHaveBeenCalledWith({
        issueId: 'issue-uuid',
        body: 'Test comment',
      });
      expect(comment.body).toBe('Test comment');
      expect(comment.author).toBe('Overdeck');
    });
  });

  describe('linkPR', () => {
    it('should create attachment for PR', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      // Mock getIssue dependency
      answerGetIssue(mockClient, issueNode({ identifier: 'MIN-42', url: 'https://linear.app/issue/MIN-42', state: { type: 'started' } }));
      (mockClient.createAttachment as any).mockResolvedValue({ success: true });

      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;

      await tracker.linkPR('MIN-42', 'https://github.com/org/repo/pull/123');

      expect(mockClient.createAttachment).toHaveBeenCalledWith({
        issueId: 'issue-uuid',
        title: 'Pull Request',
        url: 'https://github.com/org/repo/pull/123',
      });
    });
  });

  describe('request round-trips (PAN-6442)', () => {
    const ISSUE_UUID = '33333333-3333-3333-3333-333333333333';
    const teamStates = { nodes: [
      { id: 'state-progress', name: 'In Progress', type: 'started', position: 1 },
      { id: 'state-review', name: 'In Review', type: 'started', position: 2 },
    ] };

    async function trackerWithRawAnswers() {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient: any = new LinearClient({ apiKey: 'test' });
      const rawRequest = vi.fn(async (query: string) => (
        query.includes('IssueTeamStates')
          ? { data: { issue: { id: ISSUE_UUID, team: { states: teamStates } } } }
          : { data: { issue: issueNode({ id: ISSUE_UUID, identifier: 'MIN-1', state: { type: 'started' } }) } }
      ));
      mockClient.client = { rawRequest };
      mockClient.updateIssue.mockResolvedValue({ success: true });
      const tracker: any = wrap(new LinearTracker('test-api-key'));
      (tracker as any).client = mockClient;
      return { tracker, mockClient, rawRequest };
    }

    it('transitionIssue resolves team states in one rawRequest and never calls searchIssues', async () => {
      const { tracker, mockClient, rawRequest } = await trackerWithRawAnswers();

      await tracker.transitionIssue('MIN-1', 'in_review');

      expect(mockClient.searchIssues).not.toHaveBeenCalled();
      expect(rawRequest).toHaveBeenCalledTimes(1);
      expect(rawRequest).toHaveBeenCalledWith(expect.stringContaining('IssueTeamStates'), { id: 'MIN-1' });
      expect(mockClient.updateIssue).toHaveBeenCalledTimes(1);
      expect(mockClient.updateIssue).toHaveBeenCalledWith(ISSUE_UUID, { stateId: 'state-review' });
    });

    it('updateIssue with a title and state makes at most 5 requests', async () => {
      const { tracker, mockClient, rawRequest } = await trackerWithRawAnswers();

      const issue = await tracker.updateIssue('MIN-1', { title: 'Renamed', state: 'in_review' });

      expect(issue.ref).toBe('MIN-1');
      expect(rawRequest.mock.calls.length + mockClient.updateIssue.mock.calls.length).toBeLessThanOrEqual(5);
      expect(rawRequest).toHaveBeenCalledWith(expect.stringContaining('IssueTeamStates'), { id: ISSUE_UUID });
      expect(mockClient.updateIssue).toHaveBeenCalledWith(ISSUE_UUID, { title: 'Renamed' });
      expect(mockClient.searchIssues).not.toHaveBeenCalled();
    });

    it('updateIssue with no changes makes 1 request', async () => {
      const { tracker, mockClient, rawRequest } = await trackerWithRawAnswers();

      const issue = await tracker.updateIssue('MIN-1', {});

      expect(issue.ref).toBe('MIN-1');
      expect(rawRequest).toHaveBeenCalledTimes(1);
      expect(mockClient.updateIssue).not.toHaveBeenCalled();
    });
  });

  describe('state mapping', () => {
    it('should map Linear states correctly', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const mockClient = new LinearClient({ apiKey: 'test' });

      const stateTests = [
        { type: 'backlog', expected: 'open' },
        { type: 'unstarted', expected: 'open' },
        { type: 'started', expected: 'in_progress' },
        { type: 'completed', expected: 'closed' },
        { type: 'canceled', expected: 'closed' },
        // Live workspaces can add terminal custom state types outside
        // Linear's documented triage/backlog/unstarted/started/completed/
        // canceled set (confirmed on the mind-your-now MIN team's "Duplicate"
        // state, PAN-3917 w1-plan-home) — an unmapped one silently fell back
        // to 'open' and inflated every open-issue count.
        { type: 'duplicate', expected: 'closed' },
      ];

      for (const test of stateTests) {
        answerGetIssue(mockClient, issueNode({ id: 'test-id', state: { type: test.type } }));

        const tracker: any = wrap(new LinearTracker('test-api-key'));
        (tracker as any).client = mockClient;

        const issue = await tracker.getIssue('550e8400-e29b-41d4-a716-446655440000');
        expect(issue.state).toBe(test.expected);
      }
    });
  });
});
