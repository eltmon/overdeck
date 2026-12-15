/**
 * Jira Tracker Adapter (PAN-5152, FR-1).
 *
 * Implements IssueTracker for Jira Cloud (REST v3, ADF text) and Jira Data
 * Center (REST v2, wiki markup). The Jira project key is the Overdeck
 * project's `issue_prefix`. Status writes go through workflow transitions
 * (`transitionToCanonical`), which succeed with a `no-transition` outcome
 * when no transition reaches the wanted status.
 *
 * Jira delegation (PAN-6508) reads the facts a delivery only hints at — the
 * label change and the command comment, with their authors — and edits the
 * one status comment per run in place.
 */

import { Effect } from 'effect';
import type { CanonicalState } from '../../core/state-mapping.js';
import type {
  AnyTrackerError,
  Comment,
  Issue,
  IssueFilters,
  IssueState,
  IssueTracker,
  IssueUpdate,
  NewIssue,
  TrackerType,
} from './interface.js';
import { IssueNotFoundError } from './interface.js';
import { TrackerError } from '../errors.js';
import { JiraRestApi, type JiraDeployment } from './jira-api.js';
import type { JiraCredentials, JiraProjectConfig } from './jira-config.js';
import {
  formatNoTransition,
  jiraStatusMap,
  jiraStatusToCanonical,
  pickJiraTransition,
  type JiraStatusMap,
  type JiraTransition,
  type JiraTransitionOutcome,
  type JiraTransitionTarget,
} from './jira-status.js';
import { adfToMarkdown, markdownToAdf, markdownToWiki, wikiToMarkdown } from './jira-text.js';

export interface JiraTrackerOptions {
  credentials: JiraCredentials;
  /** The Jira project key, which is the Overdeck project's issue_prefix. */
  projectKey: string;
  project?: JiraProjectConfig;
  fetchImpl?: typeof fetch;
}

/** The issue fields every read requests. */
export const JIRA_ISSUE_FIELDS = 'summary,description,status,labels,assignee,reporter,priority,parent,issuetype,created,updated,duedate,subtasks';

const ISSUE_KEY = /^[A-Z][A-Z]{0,9}-\d+$/i;
const DEFAULT_LIMIT = 100;
const PAGE_SIZE = 100;

interface JiraUser {
  displayName?: string;
  accountId?: string;
  name?: string;
  /** Jira Cloud only: `atlassian` (a site user), `app`, `customer` (a service-desk customer) or `unknown`. */
  accountType?: string;
}

interface JiraRawIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    status?: { name?: string; statusCategory?: { key?: string } };
    labels?: string[];
    assignee?: JiraUser | null;
    reporter?: JiraUser | null;
    priority?: { name?: string } | null;
    parent?: { key?: string } | null;
    issuetype?: { name?: string } | null;
    created?: string;
    updated?: string;
    duedate?: string | null;
  };
}

interface JiraRawComment {
  id: string;
  body?: unknown;
  author?: JiraUser;
  updateAuthor?: JiraUser;
  created?: string;
  updated?: string;
}

interface JiraRawHistory {
  id?: string;
  author?: JiraUser;
  created?: string;
  items?: Array<Record<string, unknown>>;
}

/** A Jira user: id is the accountId on Cloud, the username on Data Center. */
export interface JiraActor {
  readonly id: string;
  readonly name: string;
}

/** One changelog history that changed the labels field. */
export interface JiraLabelChange {
  readonly historyId: string;
  readonly actorId: string | null;
  readonly actorName: string;
  readonly createdAt: string;
  /** Labels in the new value that the old value did not have. */
  readonly added: readonly string[];
}

/** What delegation needs to know about an issue. `key` is the current key, also after a move. */
export interface JiraDelegationIssue {
  readonly key: string;
  readonly labels: readonly string[];
  /** Newest first. */
  readonly labelChanges: readonly JiraLabelChange[];
}

/** A comment with the ids of the user who wrote it and the user who last edited it. */
export interface JiraCommentDetail extends Comment {
  readonly authorId: string | null;
  readonly updateAuthorId: string | null;
}

const COMMENT_ID = /^\d{1,20}$/;

/** The user's id on this deployment: accountId on Cloud, username on Data Center. */
function jiraUserId(user: JiraUser | undefined | null, deployment: JiraDeployment): string | null {
  const id = deployment === 'cloud' ? user?.accountId : user?.name;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * A changelog item's own string field. The field `toString` shares its name
 * with Object.prototype.toString, so a plain read of a missing one returns a function.
 */
function ownString(item: Record<string, unknown>, field: 'fromString' | 'toString'): string | null {
  const value = Object.hasOwn(item, field) ? item[field] : null;
  return typeof value === 'string' ? value : null;
}

function labelWords(value: string | null): string[] {
  return value === null ? [] : value.split(/\s+/).filter(word => word.length > 0);
}

/** Newest first; a timestamp Date.parse cannot read sorts last. */
function newestFirst(a: string | undefined, b: string | undefined): number {
  const at = Date.parse(a ?? '');
  const bt = Date.parse(b ?? '');
  return (Number.isNaN(bt) ? -Infinity : bt) - (Number.isNaN(at) ? -Infinity : at) || 0;
}

/**
 * Map a Jira comment author onto GitHub's association vocabulary (PAN-5696).
 * On Cloud, only a site user (`accountType: atlassian`) is a member; apps and
 * service-desk customers are not. Data Center reports no account type, and its
 * comment authors are directory users, so an author with a username is a member.
 */
function jiraCommentAssociation(author: JiraUser | undefined, deployment: JiraDeployment): string {
  if (!author) return 'NONE';
  if (deployment === 'cloud') return author.accountType === 'atlassian' ? 'MEMBER' : 'NONE';
  return author.name ? 'MEMBER' : 'NONE';
}

const PRIORITY_FROM_NAME: Record<string, number> = { highest: 1, high: 2, medium: 3, low: 4, lowest: 4 };
const PRIORITY_TO_NAME: Record<number, string> = { 1: 'Highest', 2: 'High', 3: 'Medium', 4: 'Low' };

/** Map a Jira priority name to Overdeck's 1-4 scale (D-5). Unknown or missing is 3. */
export function jiraPriorityToNumber(name: string | undefined): number {
  return (name && PRIORITY_FROM_NAME[name.trim().toLowerCase()]) || 3;
}

const CANONICAL_TO_ISSUE_STATE: Record<CanonicalState, IssueState> = {
  backlog: 'open',
  todo: 'open',
  in_progress: 'in_progress',
  in_review: 'in_review',
  verifying_on_main: 'in_review',
  done: 'closed',
  canceled: 'closed',
};

const ISSUE_STATE_TO_TARGET: Record<IssueState, JiraTransitionTarget> = {
  open: 'todo',
  in_progress: 'in_progress',
  in_review: 'in_review',
  closed: 'done',
};

/** Escape a JQL string value for use inside double quotes. */
export function escapeJql(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export class JiraTracker implements IssueTracker {
  readonly name: TrackerType = 'jira';
  readonly projectKey: string;
  private readonly api: JiraRestApi;
  private readonly statusMap: JiraStatusMap;

  constructor(options: JiraTrackerOptions) {
    this.projectKey = options.projectKey.toUpperCase();
    this.statusMap = jiraStatusMap(options.project);
    this.api = new JiraRestApi({
      site: options.project?.site || options.credentials.site,
      token: options.credentials.token,
      email: options.credentials.email,
      deployment: options.project?.deployment,
      fetchImpl: options.fetchImpl,
    });
  }

  /** The normalized site URL this tracker talks to. */
  get site(): string {
    return this.api.site;
  }

  private toMarkdown(body: unknown, deployment: JiraDeployment): string {
    if (body === null || body === undefined) return '';
    if (deployment === 'cloud' || typeof body === 'object') return adfToMarkdown(body);
    return wikiToMarkdown(String(body));
  }

  private fromMarkdown(markdown: string, deployment: JiraDeployment): unknown {
    return deployment === 'cloud' ? markdownToAdf(markdown) : markdownToWiki(markdown);
  }

  private toIssue(raw: JiraRawIssue, deployment: JiraDeployment): Issue {
    const fields = raw.fields ?? {};
    const statusName = fields.status?.name ?? '';
    const canonicalState = jiraStatusToCanonical(statusName, fields.status?.statusCategory?.key, this.statusMap);
    return {
      id: raw.id,
      ref: raw.key,
      title: fields.summary ?? '',
      description: this.toMarkdown(fields.description, deployment),
      state: CANONICAL_TO_ISSUE_STATE[canonicalState],
      canonicalState,
      rawState: statusName,
      labels: fields.labels ?? [],
      assignee: fields.assignee?.displayName,
      author: fields.reporter?.displayName,
      priority: jiraPriorityToNumber(fields.priority?.name),
      dueDate: fields.duedate ?? undefined,
      url: `${this.api.site}/browse/${raw.key}`,
      parentRef: fields.parent?.key,
      artifactType: fields.issuetype?.name,
      createdAt: fields.created ?? '',
      updatedAt: fields.updated ?? fields.created ?? '',
      tracker: 'jira',
    };
  }

  private toComment(issueKey: string, raw: JiraRawComment, deployment: JiraDeployment): Comment {
    return {
      id: raw.id,
      issueId: issueKey,
      body: this.toMarkdown(raw.body, deployment),
      author: raw.author?.displayName ?? 'Unknown',
      authorAssociation: jiraCommentAssociation(raw.author, deployment),
      createdAt: raw.created ?? '',
      updatedAt: raw.updated ?? raw.created ?? '',
    };
  }

  private issueKey(id: string): Effect.Effect<string, IssueNotFoundError> {
    const key = id.trim().toUpperCase();
    return ISSUE_KEY.test(key) ? Effect.succeed(key) : Effect.fail(new IssueNotFoundError({ id, tracker: 'jira' }));
  }

  /** Run a JQL search, paging until `limit` issues (Cloud: nextPageToken; DC: startAt). */
  private search(jql: string, limit: number): Effect.Effect<Issue[], AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const deployment = yield* self.api.resolveDeployment();
      const raws: JiraRawIssue[] = [];
      if (deployment === 'cloud') {
        let nextPageToken: string | undefined;
        do {
          const params = new URLSearchParams({ jql, fields: JIRA_ISSUE_FIELDS, maxResults: String(Math.min(PAGE_SIZE, limit - raws.length)) });
          if (nextPageToken) params.set('nextPageToken', nextPageToken);
          const page = yield* self.api.api<{ issues?: JiraRawIssue[]; nextPageToken?: string; isLast?: boolean }>('GET', `/search/jql?${params}`);
          raws.push(...(page.issues ?? []));
          nextPageToken = page.isLast === true || (page.issues ?? []).length === 0 ? undefined : page.nextPageToken;
        } while (nextPageToken && raws.length < limit);
      } else {
        let startAt = 0;
        for (;;) {
          const params = new URLSearchParams({ jql, fields: JIRA_ISSUE_FIELDS, startAt: String(startAt), maxResults: String(Math.min(PAGE_SIZE, limit - raws.length)) });
          const page = yield* self.api.api<{ issues?: JiraRawIssue[]; total?: number }>('GET', `/search?${params}`);
          const issues = page.issues ?? [];
          raws.push(...issues);
          startAt += issues.length;
          if (issues.length === 0 || raws.length >= limit || startAt >= (page.total ?? 0)) break;
        }
      }
      return raws.slice(0, limit).map(raw => self.toIssue(raw, deployment));
    });
  }

  listIssues(filters: IssueFilters = {}): Effect.Effect<Issue[], AnyTrackerError> {
    const clauses = [`project = "${escapeJql(this.projectKey)}"`];
    if (filters.state === 'closed') clauses.push('statusCategory = Done');
    else if (filters.state === 'open') clauses.push('statusCategory = "To Do"');
    else if (filters.state) clauses.push('statusCategory = "In Progress"');
    else if (!filters.includeClosed) clauses.push('statusCategory != Done');
    for (const label of filters.labels ?? []) clauses.push(`labels = "${escapeJql(label)}"`);
    if (filters.assignee) {
      clauses.push(filters.assignee === 'me' ? 'assignee = currentUser()' : `assignee = "${escapeJql(filters.assignee)}"`);
    }
    if (filters.query) clauses.push(`text ~ "${escapeJql(filters.query)}"`);
    const jql = `${clauses.join(' AND ')} ORDER BY updated DESC`;
    const state = filters.state;
    return this.search(jql, filters.limit ?? DEFAULT_LIMIT).pipe(
      Effect.map(issues => (state ? issues.filter(issue => issue.state === state) : issues)),
    );
  }

  getIssue(id: string): Effect.Effect<Issue, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      const deployment = yield* self.api.resolveDeployment();
      const raw = yield* self.api.api<JiraRawIssue>('GET', `/issue/${key}?fields=${JIRA_ISSUE_FIELDS}`);
      return self.toIssue(raw, deployment);
    });
  }

  /** Resolve a display name to the assignee field Jira expects (D-4). */
  private assigneeField(name: string, deployment: JiraDeployment): Effect.Effect<{ accountId: string } | { name: string }, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const query = deployment === 'cloud' ? `query=${encodeURIComponent(name)}` : `username=${encodeURIComponent(name)}`;
      const users = yield* self.api.api<JiraUser[]>('GET', `/user/search?${query}`);
      const user = (users ?? [])[0];
      if (deployment === 'cloud' && user?.accountId) return { accountId: user.accountId };
      if (deployment === 'datacenter' && user?.name) return { name: user.name };
      return yield* Effect.fail(new TrackerError({ tracker: 'jira', operation: 'assignee', message: `No Jira user matches "${name}"` }));
    });
  }

  private writeFields(
    update: Pick<IssueUpdate, 'title' | 'description' | 'labels' | 'assignee' | 'priority' | 'dueDate'>,
    deployment: JiraDeployment,
  ): Effect.Effect<Record<string, unknown>, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const fields: Record<string, unknown> = {};
      if (update.title !== undefined) fields.summary = update.title;
      if (update.description !== undefined) fields.description = self.fromMarkdown(update.description, deployment);
      if (update.labels !== undefined) fields.labels = update.labels;
      if (update.priority !== undefined) fields.priority = { name: PRIORITY_TO_NAME[update.priority] ?? 'Medium' };
      if (update.dueDate !== undefined) fields.duedate = update.dueDate;
      if (update.assignee !== undefined) fields.assignee = yield* self.assigneeField(update.assignee, deployment);
      return fields;
    });
  }

  updateIssue(id: string, update: IssueUpdate): Effect.Effect<Issue, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      const deployment = yield* self.api.resolveDeployment();
      const fields = yield* self.writeFields(update, deployment);
      if (Object.keys(fields).length > 0) yield* self.api.api<void>('PUT', `/issue/${key}`, { fields });
      if (update.state) yield* self.transitionToCanonical(key, ISSUE_STATE_TO_TARGET[update.state]);
      return yield* self.getIssue(key);
    });
  }

  createIssue(issue: NewIssue): Effect.Effect<Issue, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const deployment = yield* self.api.resolveDeployment();
      const fields = yield* self.writeFields(issue, deployment);
      const created = yield* self.api.api<{ id: string; key: string }>('POST', '/issue', {
        fields: { project: { key: self.projectKey }, issuetype: { name: 'Task' }, ...fields },
      });
      return yield* self.getIssue(created.key);
    });
  }

  getComments(issueId: string): Effect.Effect<Comment[], AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(issueId);
      const deployment = yield* self.api.resolveDeployment();
      const page = yield* self.api.api<{ comments?: JiraRawComment[] }>('GET', `/issue/${key}/comment?orderBy=created&maxResults=100`);
      return (page.comments ?? []).map(comment => self.toComment(key, comment, deployment));
    });
  }

  addComment(issueId: string, body: string): Effect.Effect<Comment, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(issueId);
      const deployment = yield* self.api.resolveDeployment();
      const created = yield* self.api.api<JiraRawComment>('POST', `/issue/${key}/comment`, { body: self.fromMarkdown(body, deployment) });
      return self.toComment(key, created, deployment);
    });
  }

  private toCommentDetail(issueKey: string, raw: JiraRawComment, deployment: JiraDeployment): JiraCommentDetail {
    return {
      ...this.toComment(issueKey, raw, deployment),
      authorId: jiraUserId(raw.author, deployment),
      updateAuthorId: jiraUserId(raw.updateAuthor, deployment),
    };
  }

  private commentId(issueId: string, commentId: string): Effect.Effect<string, IssueNotFoundError> {
    return COMMENT_ID.test(commentId) ? Effect.succeed(commentId) : Effect.fail(new IssueNotFoundError({ id: issueId, tracker: 'jira' }));
  }

  /** The user who owns the Jira token (PAN-6508). */
  currentUser(): Effect.Effect<JiraActor, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const deployment = yield* self.api.resolveDeployment();
      const user = yield* self.api.api<JiraUser>('GET', '/myself');
      const id = jiraUserId(user, deployment);
      if (id === null) return yield* Effect.fail(new TrackerError({ tracker: 'jira', operation: 'GET /myself', message: 'Jira returned no user id for the token owner' }));
      return { id, name: user.displayName || id };
    });
  }

  /** Users matching a name or email. On Cloud only site users (`atlassian`) are kept (PAN-6508). */
  findUsers(query: string): Effect.Effect<JiraActor[], AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const deployment = yield* self.api.resolveDeployment();
      const param = deployment === 'cloud' ? `query=${encodeURIComponent(query)}` : `username=${encodeURIComponent(query)}`;
      const users = yield* self.api.api<JiraUser[]>('GET', `/user/search?${param}`);
      const actors: JiraActor[] = [];
      for (const user of users ?? []) {
        if (deployment === 'cloud' && user.accountType !== 'atlassian') continue;
        const id = jiraUserId(user, deployment);
        if (id !== null) actors.push({ id, name: user.displayName || id });
      }
      return actors;
    });
  }

  /** The issue's labels and its label changes, newest first (PAN-6508 D-4). */
  getDelegationIssue(id: string): Effect.Effect<JiraDelegationIssue, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      const deployment = yield* self.api.resolveDeployment();
      const raw = yield* self.api.api<{ key: string; fields?: { labels?: string[] }; changelog?: { histories?: JiraRawHistory[] } }>(
        'GET',
        `/issue/${key}?fields=labels&expand=changelog`,
      );
      const labelChanges: JiraLabelChange[] = [];
      for (const history of [...(raw.changelog?.histories ?? [])].sort((a, b) => newestFirst(a.created, b.created))) {
        const items = (history.items ?? []).filter(item => item['field'] === 'labels');
        if (items.length === 0 || typeof history.id !== 'string') continue;
        const added = new Set<string>();
        for (const item of items) {
          const before = new Set(labelWords(ownString(item, 'fromString')));
          for (const word of labelWords(ownString(item, 'toString'))) if (!before.has(word)) added.add(word);
        }
        const actorId = jiraUserId(history.author, deployment);
        labelChanges.push({
          historyId: history.id,
          actorId,
          actorName: history.author?.displayName || actorId || 'Unknown',
          createdAt: history.created ?? '',
          added: [...added],
        });
      }
      return { key: raw.key, labels: raw.fields?.labels ?? [], labelChanges };
    });
  }

  /** One comment with its author ids. A comment id that is not 1-20 digits sends no request. */
  getCommentDetail(id: string, commentId: string): Effect.Effect<JiraCommentDetail, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      const comment = yield* self.commentId(id, commentId);
      const deployment = yield* self.api.resolveDeployment();
      const raw = yield* self.api.api<JiraRawComment>('GET', `/issue/${key}/comment/${comment}`);
      return self.toCommentDetail(key, raw, deployment);
    });
  }

  /** Replace a comment's text. On Cloud the edit notifies nobody (PAN-6508 D-12). */
  updateComment(id: string, commentId: string, markdown: string): Effect.Effect<void, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      const comment = yield* self.commentId(id, commentId);
      const deployment = yield* self.api.resolveDeployment();
      const query = deployment === 'cloud' ? '?notifyUsers=false' : '';
      yield* self.api.api<unknown>('PUT', `/issue/${key}/comment/${comment}${query}`, { body: self.fromMarkdown(markdown, deployment) });
    });
  }

  /** The newest of the last 100 comments written by `authorId` whose text contains `marker` (PAN-6508 D-13). */
  findCommentBy(id: string, authorId: string, marker: string): Effect.Effect<JiraCommentDetail | null, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      const deployment = yield* self.api.resolveDeployment();
      const page = yield* self.api.api<{ comments?: JiraRawComment[] }>('GET', `/issue/${key}/comment?orderBy=-created&maxResults=100`);
      const comments = [...(page.comments ?? [])].sort((a, b) => newestFirst(a.created, b.created));
      for (const raw of comments) {
        if (jiraUserId(raw.author, deployment) !== authorId) continue;
        const detail = self.toCommentDetail(key, raw, deployment);
        if (detail.body.includes(marker)) return detail;
      }
      return null;
    });
  }

  /**
   * Move an issue toward a canonical state through its workflow (D-10, D-12).
   * Network and auth failures fail the Effect; `already` and `no-transition`
   * succeed as outcomes, so a missing transition never fails the caller.
   */
  transitionToCanonical(id: string, target: JiraTransitionTarget): Effect.Effect<JiraTransitionOutcome, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(id);
      if (self.statusMap[target] === undefined) {
        return { kind: 'already', message: `Jira ${key}: no status is mapped for ${target}; nothing to do.` } as const;
      }
      const issue = yield* self.api.api<JiraRawIssue>('GET', `/issue/${key}?fields=status`);
      const current = issue.fields?.status?.name ?? '';
      const { transitions } = yield* self.api.api<{ transitions?: JiraTransition[] }>('GET', `/issue/${key}/transitions`);
      const choice = pickJiraTransition(current, transitions ?? [], target, self.statusMap);
      if (choice.kind === 'already') {
        return { kind: 'already', message: `Jira ${key}: already in "${current}".` } as const;
      }
      if (choice.kind === 'no-transition') {
        return { kind: 'no-transition', message: formatNoTransition(key, choice) } as const;
      }
      yield* self.api.api<void>('POST', `/issue/${key}/transitions`, { transition: { id: choice.id } });
      return { kind: 'transitioned', message: `Jira ${key}: moved from "${current}" to "${choice.toName}".` } as const;
    });
  }

  transitionIssue(id: string, state: IssueState): Effect.Effect<void, AnyTrackerError> {
    return this.transitionToCanonical(id, ISSUE_STATE_TO_TARGET[state]).pipe(Effect.asVoid);
  }

  linkPR(issueId: string, prUrl: string): Effect.Effect<void, AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(issueId);
      const prNumber = /\/pull\/(\d+)/.exec(prUrl)?.[1];
      yield* self.api.api<unknown>('POST', `/issue/${key}/remotelink`, {
        globalId: prUrl,
        object: { url: prUrl, title: `Pull request ${prNumber ? `#${prNumber}` : prUrl}` },
      });
    });
  }

  /** Children of an epic and subtasks of an issue (CP-3). */
  getChildIssues(parentId: string): Effect.Effect<Issue[], AnyTrackerError> {
    const self = this;
    return Effect.gen(function* () {
      const key = yield* self.issueKey(parentId);
      const deployment = yield* self.api.resolveDeployment();
      const order = ' ORDER BY created ASC';
      if (deployment === 'cloud') return yield* self.search(`parent = ${key}${order}`, DEFAULT_LIMIT);
      return yield* self.search(`parent = ${key} OR "Epic Link" = ${key}${order}`, DEFAULT_LIMIT).pipe(
        Effect.catchIf(
          (error): error is TrackerError => error instanceof TrackerError && /: 400$/.test(error.message),
          () => self.search(`parent = ${key}${order}`, DEFAULT_LIMIT),
        ),
      );
    });
  }
}
