/**
 * Linear Issue Tracker Adapter
 *
 * Implements IssueTracker interface for Linear.
 */

import { Effect } from 'effect';
import type { LinearClient } from '@linear/sdk';
import type {
  Issue,
  IssueFilters,
  IssueState,
  IssueTracker,
  IssueUpdate,
  NewIssue,
  Comment,
  TrackerType,
} from './interface.js';
import { IssueNotFoundError, TrackerAuthError } from './interface.js';
import { LinearApiError } from '../errors.js';
import { createLinearClient } from './linear-client.js';

// Map Linear state types to our normalized states. Linear's SDK documents
// `state.type` as one of triage/backlog/unstarted/started/completed/canceled,
// but live workspaces can add further terminal custom types outside that
// list (e.g. a "Duplicate" state reporting `type: "duplicate"` — confirmed
// against the mind-your-now MIN team, PAN-3917 w1-plan-home) — unmapped types
// default to 'open' below, so a new terminal type silently inflates every
// open-issue count until it is added here.
const STATE_MAP: Record<string, IssueState> = {
  backlog: 'open',
  unstarted: 'open',
  started: 'in_progress',
  completed: 'closed',
  canceled: 'closed',
  duplicate: 'closed',
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Wrap an arbitrary Linear SDK promise as an Effect that emits LinearApiError
 * on failure.
 */
function linearCall<A>(
  operation: string,
  thunk: () => Promise<A>,
): Effect.Effect<A, LinearApiError> {
  return Effect.tryPromise({
    try: thunk,
    catch: (error) => {
      const message =
        (error as { message?: string } | undefined)?.message ?? String(error);
      // The SDK keeps what went wrong in `raw`; the network's own errors must stay readable as such.
      const raw = (error as { raw?: unknown } | undefined)?.raw;
      return new LinearApiError({ operation, message, cause: raw instanceof Error ? raw : error });
    },
  });
}

/** Linear answers a question about an issue it does not know with this error. Any other failure says nothing about the issue. */
function notFoundOr(error: LinearApiError, id: string): IssueNotFoundError | LinearApiError {
  return /\bentity not found\b/i.test(error.message) ? new IssueNotFoundError({ id, tracker: 'linear' }) : error;
}

interface RawListedIssueNode {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  priority?: number | null;
  dueDate?: string | null;
  createdAt: string;
  updatedAt: string;
  state?: { type?: string | null; name?: string | null } | null;
  assignee?: { name?: string | null } | null;
  labels?: { nodes?: Array<{ name?: string | null }> | null } | null;
  /** Asked for by CHILD_ISSUES_QUERY only. */
  trashed?: boolean | null;
}

/** PAN-6442: one request for an issue with its state, assignee and labels inlined (as listIssues does). */
const GET_ISSUE_QUERY = `query GetIssue($id: String!) {
  issue(id: $id) {
    id identifier title description url priority dueDate createdAt updatedAt
    state { type name } assignee { name } labels { nodes { name } }
  }
}`;

/**
 * PAN-7137: a parent's direct children, with their relations inlined. Archived
 * ones are included, because Linear archives old finished issues by itself.
 */
const CHILD_ISSUES_QUERY = `query ChildIssues($id: String!, $first: Int!, $after: String) {
  issue(id: $id) {
    children(first: $first, after: $after, includeArchived: true) {
      nodes {
        id identifier title description url priority dueDate createdAt updatedAt trashed
        state { type name } assignee { name } labels { nodes { name } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** PAN-7137: one more than an epic read shows, so its caller can tell that more exist. */
const MAX_CHILD_ISSUES = 101;

const ISSUES_PER_REF_REQUEST = 50;

/** PAN-7396: archived ones included, because Linear archives old finished issues by itself. */
const ISSUES_BY_REF_QUERY = `query IssuesByRef($filter: IssueFilter, $first: Int!) {
  issues(filter: $filter, first: $first, includeArchived: true) {
    nodes {
      id identifier title description url priority dueDate createdAt updatedAt
      state { type name } assignee { name } labels { nodes { name } }
    }
  }
}`;

/** PAN-6442: just the issue's state, for callers that only ask whether it is closed. */
const GET_ISSUE_STATE_QUERY = `query GetIssueState($id: String!) {
  issue(id: $id) { identifier state { type } }
}`;

/** PAN-6442: an issue's id and its team's workflow states in one request (a state transition's lookup). */
const ISSUE_TEAM_STATES_QUERY = `query IssueTeamStates($id: String!) {
  issue(id: $id) { id team { states { nodes { id name type position } } } }
}`;

interface RawWorkflowState {
  id: string;
  name: string;
  type: string;
  position?: number | null;
}

interface RawIssueTeamStates {
  issue?: { id: string; team?: { states?: { nodes?: RawWorkflowState[] | null } | null } | null } | null;
}

/** Linear's issue(id) accepts both UUIDs and identifiers ("MIN-852"). */
function isLinearIssueId(id: string): boolean {
  return UUID_RE.test(id) || /^([A-Z]+)-(\d+)$/i.test(id);
}

interface RawListIssuesResponse {
  issues?: {
    nodes?: RawListedIssueNode[];
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
  } | null;
}

interface RawChildIssuesResponse {
  issue?: { children?: RawListIssuesResponse['issues'] } | null;
}

export class LinearTracker implements IssueTracker {
  readonly name: TrackerType = 'linear';
  private client: LinearClient;
  private defaultTeam?: string;

  constructor(apiKey: string, options?: { team?: string }) {
    if (!apiKey) {
      throw new TrackerAuthError({
        tracker: 'linear',
        message: 'API key is required',
      });
    }
    this.client = createLinearClient(apiKey);
    this.defaultTeam = options?.team;
  }

  listIssues(filters?: IssueFilters): Effect.Effect<Issue[], LinearApiError> {
    const team = filters?.team ?? this.defaultTeam;
    const self = this;

    return linearCall('listIssues', async () => {
      const limit = filters?.limit;
      const filter = {
        team: team ? { key: { eq: team } } : undefined,
        state: filters?.state
          ? { type: { eq: self.reverseMapState(filters.state) } }
          : filters?.includeClosed
            ? undefined
            : { type: { neq: 'completed' } },
        labels: filters?.labels?.length
          ? { name: { in: filters.labels } }
          : undefined,
        assignee: filters?.assignee
          ? { name: { containsIgnoreCase: filters.assignee } }
          : undefined,
      };

      // One raw GraphQL request per page with state/assignee/labels inlined.
      // The SDK connection walk (client.issues + normalizeIssue) lazy-loads
      // those three relations as separate API requests PER ISSUE, so an
      // includeClosed full-team listing cost pages + 3N requests — one
      // mind-your-now membership gather burned Linear's entire 2500/hr
      // budget (PAN-2880).
      const query = `query ListIssues($filter: IssueFilter, $first: Int!, $after: String) {
        issues(filter: $filter, first: $first, after: $after) {
          nodes {
            id identifier title description url priority dueDate createdAt updatedAt
            state { type name } assignee { name } labels { nodes { name } }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`;

      const nodes: RawListedIssueNode[] = [];
      let after: string | null = null;
      do {
        const first = Math.min(limit === undefined ? 50 : limit - nodes.length, 50);
        const response: { data?: RawListIssuesResponse } = await self.client.client.rawRequest<RawListIssuesResponse, Record<string, unknown>>(
          query,
          { filter, first, after },
        );
        const page: RawListIssuesResponse['issues'] = response.data?.issues;
        if (!page?.nodes || !Array.isArray(page.nodes)) {
          throw new Error('Incomplete Linear issues response');
        }
        nodes.push(...page.nodes);
        after = page.pageInfo?.hasNextPage && page.pageInfo.endCursor ? page.pageInfo.endCursor : null;
      } while (after !== null && (limit === undefined || nodes.length < limit));

      const bounded = limit === undefined ? nodes : nodes.slice(0, limit);
      return bounded.map((node) => self.normalizeListedIssue(node));
    });
  }

  getIssue(
    id: string,
  ): Effect.Effect<Issue, IssueNotFoundError | LinearApiError> {
    const self = this;
    return linearCall('getIssue', async () => {
      // Linear's issue(id) accepts both UUIDs and identifiers ("MIN-852"); the
      // identifier form never goes through searchIssues (PAN-3337). PAN-6442:
      // one raw request with state, assignee and labels inlined, where the SDK
      // object cost one request plus one per lazy relation.
      if (!isLinearIssueId(id)) return null;
      const response = await self.client.client.rawRequest<{ issue?: RawListedIssueNode | null }, { id: string }>(
        GET_ISSUE_QUERY,
        { id },
      );
      return response.data?.issue ? self.normalizeListedIssue(response.data.issue) : null;
    }).pipe(
      Effect.flatMap((issue) =>
        issue
          ? Effect.succeed(issue)
          : Effect.fail(new IssueNotFoundError({ id, tracker: 'linear' })),
      ),
      Effect.catchTag('LinearApiError', (error) => Effect.fail(notFoundOr(error, id))),
    );
  }

  /**
   * PAN-7396: many issues in one request per 50, by reference. An issue Linear
   * does not know is absent from the result. A failed request fails the read,
   * and says nothing about the issues. Linear-only (not on IssueTracker).
   */
  getIssuesByRef(refs: readonly string[]): Effect.Effect<Map<string, Issue>, LinearApiError> {
    const self = this;
    return linearCall('getIssuesByRef', async () => {
      const found = new Map<string, Issue>();
      for (let offset = 0; offset < refs.length; offset += ISSUES_PER_REF_REQUEST) {
        const numbersByTeam = new Map<string, number[]>();
        for (const ref of refs.slice(offset, offset + ISSUES_PER_REF_REQUEST)) {
          const [, team, number] = /^([A-Z][A-Z0-9]*)-(\d+)$/i.exec(ref) ?? [];
          if (team && number) numbersByTeam.set(team.toUpperCase(), [...numbersByTeam.get(team.toUpperCase()) ?? [], Number(number)]);
        }
        if (numbersByTeam.size === 0) continue;
        const filter = { or: [...numbersByTeam].map(([team, numbers]) => ({ team: { key: { eq: team } }, number: { in: numbers } })) };
        const response = await self.client.client.rawRequest<RawListIssuesResponse, Record<string, unknown>>(
          ISSUES_BY_REF_QUERY,
          { filter, first: ISSUES_PER_REF_REQUEST },
        );
        const nodes = response.data?.issues?.nodes;
        if (!Array.isArray(nodes)) throw new Error('Incomplete Linear issues response');
        for (const node of nodes) found.set(node.identifier.toUpperCase(), self.normalizeListedIssue(node));
      }
      return found;
    });
  }

  /**
   * PAN-6442: only the issue's ref and mapped state, in one request. Linear-only
   * (not on IssueTracker); callers that only need closed/open use it.
   */
  getIssueState(
    id: string,
  ): Effect.Effect<{ ref: string; state: IssueState }, IssueNotFoundError | LinearApiError> {
    const self = this;
    return linearCall('getIssueState', async () => {
      if (!isLinearIssueId(id)) return null;
      const response = await self.client.client.rawRequest<
        { issue?: { identifier: string; state?: { type?: string | null } | null } | null },
        { id: string }
      >(GET_ISSUE_STATE_QUERY, { id });
      const node = response.data?.issue;
      return node ? { ref: node.identifier, state: self.mapState(node.state?.type ?? 'backlog') } : null;
    }).pipe(
      Effect.flatMap((result) =>
        result
          ? Effect.succeed(result)
          : Effect.fail(new IssueNotFoundError({ id, tracker: 'linear' })),
      ),
      Effect.catchTag('LinearApiError', (error) => Effect.fail(notFoundOr(error, id))),
    );
  }

  updateIssue(
    id: string,
    update: IssueUpdate,
  ): Effect.Effect<Issue, IssueNotFoundError | LinearApiError> {
    const self = this;
    return self.getIssue(id).pipe(
      Effect.flatMap((issue) => {
        const updatePayload: Record<string, unknown> = {};

        if (update.title !== undefined) updatePayload.title = update.title;
        if (update.description !== undefined)
          updatePayload.description = update.description;
        if (update.priority !== undefined) updatePayload.priority = update.priority;
        if (update.dueDate !== undefined) updatePayload.dueDate = update.dueDate;

        // PAN-6442: an empty update needs no write and no re-read.
        if (update.state === undefined && Object.keys(updatePayload).length === 0) {
          return Effect.succeed(issue);
        }

        // The UUID skips a second id lookup inside transitionIssue.
        const stateTransition: Effect.Effect<void, IssueNotFoundError | LinearApiError> =
          update.state !== undefined
            ? self.transitionIssue(issue.id, update.state)
            : Effect.succeed(undefined);

        const applyDirect: Effect.Effect<void, LinearApiError> =
          Object.keys(updatePayload).length > 0
            ? linearCall('updateIssue', () =>
                self.client.updateIssue(issue.id, updatePayload),
              ).pipe(Effect.asVoid)
            : Effect.succeed(undefined);

        return stateTransition.pipe(
          Effect.flatMap(() => applyDirect),
          Effect.flatMap(() => self.getIssue(id)),
        );
      }),
    );
  }

  createIssue(newIssue: NewIssue): Effect.Effect<Issue, LinearApiError> {
    const team = newIssue.team ?? this.defaultTeam;
    const self = this;

    if (!team) {
      return Effect.fail(
        new LinearApiError({
          operation: 'createIssue:lookupTeam',
          message: 'Team is required to create an issue',
        }),
      );
    }

    return linearCall('createIssue:lookupTeam', () =>
      self.client.teams({ filter: { key: { eq: team } } }),
    ).pipe(
      Effect.flatMap((teams) => {
        if (teams.nodes.length === 0) {
          return Effect.fail(
            new LinearApiError({
              operation: 'createIssue:lookupTeam',
              message: `Team not found: ${team}`,
            }),
          );
        }

        const teamId = teams.nodes[0].id;

        return linearCall('createIssue', () =>
          self.client.createIssue({
            teamId,
            title: newIssue.title,
            description: newIssue.description,
            priority: newIssue.priority,
            dueDate: newIssue.dueDate,
          }),
        ).pipe(
          Effect.flatMap((result) =>
            linearCall('createIssue:fetchCreated', async () => {
              const created = await result.issue;
              if (!created) throw new Error('Failed to create issue');
              return await self.normalizeIssue(created);
            }),
          ),
        );
      }),
    );
  }

  getComments(issueId: string): Effect.Effect<Comment[], LinearApiError> {
    const self = this;
    return linearCall('getComments', async () => {
      const issue = await self.client.issue(issueId);
      const comments = await issue.comments();

      // One fetch per distinct author, not per comment.
      const users = new Map<string, Promise<{ name: string; app: boolean } | undefined>>();
      return Promise.all(comments.nodes.map(async (c) => {
        // A comment from a workspace user is trusted; one synced from outside
        // Linear (external user, bot actor, app user) is not (PAN-5696).
        if (c.userId && !users.has(c.userId)) users.set(c.userId, Promise.resolve(c.user));
        const user = c.userId ? await users.get(c.userId) : undefined;
        const trusted = Boolean(user) && !user?.app && !c.externalUserId && !c.botActor;
        return {
          id: c.id,
          issueId,
          body: c.body,
          author: user?.name ?? 'Unknown',
          authorAssociation: trusted ? 'MEMBER' : 'NONE',
          createdAt: c.createdAt.toISOString(),
          updatedAt: c.updatedAt.toISOString(),
        };
      }));
    });
  }

  addComment(issueId: string, body: string): Effect.Effect<Comment, LinearApiError> {
    const self = this;
    return linearCall('addComment', async () => {
      const result = await self.client.createComment({ issueId, body });
      const comment = await result.comment;
      if (!comment) throw new Error('Failed to create comment');

      return {
        id: comment.id,
        issueId,
        body: comment.body,
        author: 'Overdeck', // Simplified
        createdAt: comment.createdAt.toISOString(),
        updatedAt: comment.updatedAt.toISOString(),
      };
    });
  }

  transitionIssue(
    id: string,
    state: IssueState,
  ): Effect.Effect<void, IssueNotFoundError | LinearApiError> {
    const self = this;

    // PAN-6442: the issue and its team's states in one raw request; issue(id:)
    // accepts identifiers and UUIDs, so searchIssues is not needed.
    return linearCall('transitionIssue:resolve', async () => {
      if (!isLinearIssueId(id)) return null;
      const response = await self.client.client.rawRequest<RawIssueTeamStates, { id: string }>(
        ISSUE_TEAM_STATES_QUERY,
        { id },
      );
      return response.data?.issue ?? null;
    }).pipe(
      Effect.flatMap((linearIssue): Effect.Effect<void, IssueNotFoundError | LinearApiError> => {
        if (!linearIssue) {
          return Effect.fail(new IssueNotFoundError({ id, tracker: 'linear' }));
        }

        return linearCall('transitionIssue:apply', async () => {
          const team = linearIssue.team;
          if (!team) {
            throw new Error('Could not determine issue team');
          }

          const states = { nodes: team.states?.nodes ?? [] };

          let targetState: any;
          if (state === 'in_review') {
            targetState = states.nodes.find(
              (s: any) => s.name.toLowerCase() === 'in review',
            );
            if (!targetState) {
              const startedStates = states.nodes
                .filter((s: any) => s.type === 'started')
                .sort(
                  (a: any, b: any) => (a.position ?? 0) - (b.position ?? 0),
                );
              targetState = startedStates[0];
              if (!targetState) {
                throw new Error(
                  'No "In Review" or "started" state found in Linear',
                );
              }
            }
          } else {
            const targetStateType = self.reverseMapState(state);
            const matchingStates = states.nodes
              .filter((s: any) => s.type === targetStateType)
              .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0));
            targetState = matchingStates[0];
            if (!targetState) {
              throw new Error(
                `No state found matching type: ${targetStateType}`,
              );
            }
          }

          await self.client.updateIssue(linearIssue.id, {
            stateId: targetState.id,
          });
        });
      }),
    );
  }

  linkPR(
    issueId: string,
    prUrl: string,
  ): Effect.Effect<void, IssueNotFoundError | LinearApiError> {
    const self = this;
    return self.getIssue(issueId).pipe(
      Effect.flatMap((issue) =>
        linearCall('linkPR', () =>
          self.client.createAttachment({
            issueId: issue.id,
            title: 'Pull Request',
            url: prUrl,
          }),
        ),
      ),
      Effect.asVoid,
    );
  }

  /**
   * PAN-7137: the direct children, open and closed, at most 101. One raw request
   * per page; the SDK's relation walk costs three more requests per child (PAN-2880).
   */
  getChildIssues(parentId: string): Effect.Effect<Issue[], IssueNotFoundError | LinearApiError> {
    const self = this;
    return linearCall('getChildIssues', async () => {
      if (!isLinearIssueId(parentId)) return null;
      const nodes: RawListedIssueNode[] = [];
      let after: string | null = null;
      do {
        const first = Math.min(MAX_CHILD_ISSUES - nodes.length, 50);
        const response: { data?: RawChildIssuesResponse } = await self.client.client.rawRequest<RawChildIssuesResponse, Record<string, unknown>>(
          CHILD_ISSUES_QUERY,
          { id: parentId, first, after },
        );
        if (response.data?.issue === null) return null;
        const page: RawListIssuesResponse['issues'] = response.data?.issue?.children;
        if (!page?.nodes || !Array.isArray(page.nodes)) {
          throw new Error('Incomplete Linear child issues response');
        }
        nodes.push(...page.nodes);
        after = page.pageInfo?.hasNextPage && page.pageInfo.endCursor ? page.pageInfo.endCursor : null;
      } while (after !== null && nodes.length < MAX_CHILD_ISSUES);
      return nodes.filter((node) => !node.trashed).map((node) => self.normalizeListedIssue(node));
    }).pipe(
      Effect.flatMap((issues) =>
        issues
          ? Effect.succeed(issues)
          : Effect.fail(new IssueNotFoundError({ id: parentId, tracker: 'linear' })),
      ),
      // Linear answers an unknown identifier with this error, not with a null issue.
      Effect.catchIf(
        (error) => error._tag === 'LinearApiError' && error.message.startsWith('Entity not found: Issue'),
        () => Effect.fail(new IssueNotFoundError({ id: parentId, tracker: 'linear' })),
      ),
    );
  }

  /** Map a raw-GraphQL listed node (relations already inlined) — no lazy SDK loads. */
  private normalizeListedIssue(node: RawListedIssueNode): Issue {
    return {
      id: node.id,
      ref: node.identifier,
      title: node.title,
      description: node.description ?? '',
      state: this.mapState(node.state?.type ?? 'backlog'),
      // PAN-7108: the tracker's own status name, for a kept ticket's honest display.
      ...(node.state?.name ? { rawState: node.state.name } : {}),
      // PAN-7137: a cancelled ticket is closed, and its reader says so.
      ...(node.state?.type === 'canceled' || node.state?.type === 'duplicate' ? { canonicalState: 'canceled' as const } : {}),
      labels: node.labels?.nodes?.flatMap((label) => (label.name ? [label.name] : [])) ?? [],
      assignee: node.assignee?.name ?? undefined,
      url: node.url,
      tracker: 'linear',
      priority: node.priority ?? undefined,
      dueDate: node.dueDate ?? undefined,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
    };
  }

  private async normalizeIssue(linearIssue: any): Promise<Issue> {
    const state = await linearIssue.state;
    const assignee = await linearIssue.assignee;
    const labels = await linearIssue.labels();

    // Handle dueDate - can be Date, string, or undefined
    let dueDate: string | undefined;
    if (linearIssue.dueDate) {
      dueDate = linearIssue.dueDate instanceof Date
        ? linearIssue.dueDate.toISOString()
        : String(linearIssue.dueDate);
    }

    return {
      id: linearIssue.id,
      ref: linearIssue.identifier,
      title: linearIssue.title,
      description: linearIssue.description ?? '',
      state: this.mapState(state?.type ?? 'backlog'),
      // PAN-7108: the tracker's own status name, for a kept ticket's honest display.
      ...(state?.name ? { rawState: state.name } : {}),
      labels: labels?.nodes?.map((l: any) => l.name) ?? [],
      assignee: assignee?.name,
      url: linearIssue.url,
      tracker: 'linear',
      priority: linearIssue.priority,
      dueDate,
      createdAt: linearIssue.createdAt instanceof Date
        ? linearIssue.createdAt.toISOString()
        : String(linearIssue.createdAt),
      updatedAt: linearIssue.updatedAt instanceof Date
        ? linearIssue.updatedAt.toISOString()
        : String(linearIssue.updatedAt),
    };
  }

  private mapState(linearState: string): IssueState {
    return STATE_MAP[linearState] ?? 'open';
  }

  private reverseMapState(state: IssueState): string {
    switch (state) {
      case 'open':
        return 'unstarted';
      case 'in_progress':
      case 'in_review':
        return 'started';
      case 'closed':
        return 'completed';
      default:
        return 'unstarted';
    }
  }
}
