/**
 * The one "Needs you" list (PAN-7283), and the only place that decides what stands for what.
 *
 * The server builds it for each caller from what that caller may read; a page without a server that
 * does so runs the same function on its own feeds. A page then only ever removes from it
 * (`openNeedsYouItems`): what this tab answered or dismissed.
 *
 * One item per issue. Agents and conversations that ask, a budget hold and a push that waits stand
 * for their issue; its derived state and its Activity row then only add to that item. A Flywheel
 * request, an agent's question asked in passing and a linked machine's row stand for nothing but
 * themselves.
 */
import { type FeedEntryRow, type FeedFamily, type FeedIssueRow, feedQuestionText, type FeedRow } from './activity-feed';
import type { DerivedIssueState } from './derived-issue-state';
import { type FlywheelLastTick, type FlywheelNeedsYouItem, needsYouItemKey, needsYouPlainText, parseNeedsYouTarget, splitNeedsYouItems } from './flywheel-derived';
import { isBlockingDecision, type IssueTitles, type NeedsYouDecision, questionIssueIds } from './needs-you-decisions';
import { describePendingInput, formatIssueRef, needsYouAction, type PendingInputSubject } from './needs-you-input';

// ─── The Flywheel's rows ─────────────────────────────────────────────────────

export interface FlywheelNeedsYouRow {
  key: string;
  text: string;
  /** `text` as plain text, without its trailing `<https://…>` target. */
  label: string;
  target?: string;
  /** The first-raised tick message's id, when the server sent one. */
  messageId?: string;
  /** The paragraph of that message that asks, as Markdown (PAN-7710). */
  context?: string;
  firstRaisedTick?: number;
  firstRaisedAt?: string;
  /** What the operator already answered (PAN-7710). */
  answer?: FlywheelNeedsYouItem['answer'];
}

/** One row per item; the server's first-raised id, when it sent one (PAN-5198, PAN-5239). */
export function flywheelNeedsYouRows(tick: Pick<FlywheelLastTick, 'needsYou' | 'needsYouItems'>): FlywheelNeedsYouRow[] {
  const items = tick.needsYouItems ?? splitNeedsYouItems(tick.needsYou).map((text) => ({ text }));
  return items.map((item) => {
    const { label, target } = parseNeedsYouTarget(item.text);
    return {
      key: needsYouItemKey(item.text),
      text: item.text,
      label: needsYouPlainText(label),
      ...(target ? { target } : {}),
      ...('firstRaisedMessageId' in item && item.firstRaisedMessageId ? { messageId: item.firstRaisedMessageId } : {}),
      ...('context' in item && item.context ? { context: item.context } : {}),
      ...('firstRaisedTick' in item ? { firstRaisedTick: item.firstRaisedTick, firstRaisedAt: item.firstRaisedAt } : {}),
      ...('answer' in item && item.answer ? { answer: item.answer } : {}),
    };
  });
}

const ISSUE_IDS_IN_TEXT = /\b[A-Z][A-Z0-9]+-\d+\b/g;

/** Every distinct issue id in a Flywheel row's label, in order; the URL is never searched (PAN-5684 D3). */
export function flywheelRowIssueIds(row: Pick<FlywheelNeedsYouRow, 'label'>): string[] {
  return [...new Set(row.label.match(ISSUE_IDS_IN_TEXT) ?? [])];
}

/** Whether `target` parses as a URL; a Flywheel row's text can end in a malformed `<…>` (PAN-5684 review). */
export function isParsableNeedsYouTarget(target: string): boolean {
  try {
    new URL(target);
    return true;
  } catch {
    return false;
  }
}

// ─── System rows ─────────────────────────────────────────────────────────────

/** An Activity message as a row title and the rest of its text. */
export function splitActivityMessage(message: string): { title: string; rest: string } {
  const text = message.trim().replace(/^\[[\w-]+\]\s*/, '');
  const end = /[.!?]\s+(?=[A-Z0-9"“])/.exec(text);
  const title = end ? text.slice(0, end.index + 1) : text;
  return { title: title.replace(/\.$/, ''), rest: end ? text.slice(end.index + end[0].length) : '' };
}

/** The title of a host condition's row; the message is then its text. */
export const FEED_CONDITION_TITLES: Partial<Record<FeedFamily, string>> = {
  memory: 'Memory is critical',
  cpu: 'The CPU is overloaded',
  disk: 'Disk space is critical',
  process: 'A process is running away',
};

// ─── The list ────────────────────────────────────────────────────────────────

export type NeedsYouKind = 'pending-input' | 'issue' | 'flywheel' | 'decision' | 'system';

/** One thing the operator must act on, as data: a page adds how to open it. */
export interface NeedsYouListItem {
  /** 'issue:<ID>' | 'conversation:<name>' | 'agent:<id>' | 'flywheel:<needsYouItemKey(text)>' | 'decision:<id>' | 'entry:<activity id>' */
  key: string;
  kind: NeedsYouKind;
  projectKey?: string;
  title: string;
  ask: string;
  since?: string;
  /** The upper-case issue this item is about (PAN-5684); read this, never the key prefix. */
  issueId?: string;
  /** A Flywheel row's `<https://…>` target (PAN-5684), or the pull request of a refused merge (PAN-7580). */
  target?: string;
  /** `pending-input`: everyone who waits here, longest first. One issue can have several. */
  subjects?: PendingInputSubject[];
  /** `decision`: what to decide. */
  decision?: NeedsYouDecision;
  /** `flywheel`: the request itself, to read and to answer (PAN-7710). An older server does not send it. */
  flywheel?: FlywheelNeedsYouRow;
  /** The issue's Activity row: its stage, its sentence and what it offers (Retry start, Start agent). */
  row?: FeedIssueRow;
  /** `system`: a host condition or another Activity row without an issue. */
  entry?: FeedEntryRow;
}

export interface NeedsYouProjects {
  issue(issueId: string): string | undefined;
  conversation(name: string): string | undefined;
}

export interface NeedsYouListSources {
  /** Already beside the usage-limit hold (`subjectsBesideHold`). */
  readonly subjects: readonly PendingInputSubject[];
  readonly decisions: readonly NeedsYouDecision[];
  readonly derived: Readonly<Record<string, Pick<DerivedIssueState, 'attention' | 'mergeRefusal'> | undefined>>;
  readonly flywheelRows: readonly FlywheelNeedsYouRow[];
  /** The Activity rows that need a person. */
  readonly feedRows?: readonly FeedRow[];
  /** The open permission requests of the Channels bridge, by who asked. */
  readonly permissions?: ReadonlyArray<{ readonly requestId: string; readonly agentId: string }>;
  readonly titles: IssueTitles;
  readonly projectOf: NeedsYouProjects;
}

/** What one tab has answered or dismissed, before the server knows. */
export interface NeedsYouResolution {
  readonly answeredToolUseIds: ReadonlySet<string>;
  readonly dismissedSubjectIds: ReadonlySet<string>;
  readonly resolvedPlanToolUseIds: ReadonlySet<string>;
  readonly dismissedPlanSubjectIds: ReadonlySet<string>;
}

const NOTHING_RESOLVED: NeedsYouResolution = {
  answeredToolUseIds: new Set(),
  dismissedSubjectIds: new Set(),
  resolvedPlanToolUseIds: new Set(),
  dismissedPlanSubjectIds: new Set(),
};

const DEFAULT_ISSUE_ASK = 'Waiting on your input';

/** The Needs-you item key of a pending-input subject. */
export function pendingInputItemKey(subject: Pick<PendingInputSubject, 'issueId' | 'source' | 'agentId'>): string {
  const issueId = subject.issueId?.toUpperCase();
  return issueId ? `issue:${issueId}` : `${subject.source}:${subject.agentId}`;
}

function openParts(subject: PendingInputSubject, resolution: NeedsYouResolution): { question: boolean; plan: boolean } {
  const toolUseId = subject.pendingAskUserQuestion?.toolUseId;
  const planToolUseId = subject.pendingProposedPlan?.toolUseId;
  return {
    question: !!toolUseId && !resolution.answeredToolUseIds.has(toolUseId) && !resolution.dismissedSubjectIds.has(subject.agentId),
    plan: !!planToolUseId && !resolution.resolvedPlanToolUseIds.has(planToolUseId) && !resolution.dismissedPlanSubjectIds.has(subject.agentId),
  };
}

/**
 * The Needs-you resolution rule: a subject with an AskUserQuestion or plan payload stays while any
 * payload is unanswered and undismissed; a subject with no payload stays until it is dismissed.
 */
export function isSubjectUnresolved(subject: PendingInputSubject, resolution: NeedsYouResolution): boolean {
  const hasPayload = Boolean(subject.pendingAskUserQuestion?.toolUseId || subject.pendingProposedPlan?.toolUseId);
  if (!hasPayload) return !resolution.dismissedSubjectIds.has(subject.agentId);
  const { question, plan } = openParts(subject, resolution);
  return question || plan;
}

function subjectAsk(subject: PendingInputSubject, resolution: NeedsYouResolution): string {
  const { question, plan } = openParts(subject, resolution);
  return (question ? subject.pendingAskUserQuestion?.questions?.[0]?.question : undefined)
    ?? (plan ? 'Plan awaiting your approval' : undefined)
    ?? subject.permissionSummary
    ?? describePendingInput(subject.kinds);
}

/** "2 questions" when more than one agent or conversation waits at one item, else null. */
export function severalWaiting(subjects: readonly PendingInputSubject[] | undefined): string | null {
  if (!subjects || subjects.length < 2) return null;
  return `${subjects.length} ${subjects.every((subject) => subject.pendingAskUserQuestion) ? 'questions' : 'requests'}`;
}

/** The ask of everyone who waits at one item. Several say so first, so that nobody waits unseen. */
function subjectsAsk(subjects: readonly PendingInputSubject[], resolution: NeedsYouResolution): Pick<NeedsYouListItem, 'ask' | 'since'> {
  const [first] = subjects;
  if (!first) return { ask: DEFAULT_ISSUE_ASK };
  const ask = subjectAsk(first, resolution);
  const several = severalWaiting(subjects);
  return { ask: several ? `${several}. First: ${ask}` : ask, ...(first.since ? { since: first.since } : {}) };
}

function decisionAsk(decision: NeedsYouDecision): string {
  const { agentRequest: request, agentQuestion: question } = decision;
  if (request?.kind === 'sign-in') return request.signIns[0]?.reason ?? describePendingInput(decision.kinds);
  if (request) return request.kind === 'secret' ? `Secret requested: ${request.name}` : `Machine link requested: ${request.hint}`;
  // A question from Codex's own tool has no context (PAN-8359).
  if (question?.context) return question.context;
  return decision.permissionSummary ?? decision.pendingQuestionPrompt ?? needsYouAction(decision.kinds) ?? describePendingInput(decision.kinds);
}

/** The issue a decision stands for, or undefined. A question's issue is only what it is about. */
function decidedIssueId(decision: NeedsYouDecision): string | undefined {
  return decision.remote || decision.agentQuestion ? undefined : decision.issueId?.toUpperCase();
}

/** Items with a `since` first, oldest first; then the rest in their order. */
function sorted(items: readonly NeedsYouListItem[]): NeedsYouListItem[] {
  const dated = items.filter((item) => item.since).sort((a, b) => a.since!.localeCompare(b.since!));
  return [...dated, ...items.filter((item) => !item.since)];
}

export function buildNeedsYouList(sources: NeedsYouListSources): NeedsYouListItem[] {
  const { titles, projectOf } = sources;
  const items = new Map<string, NeedsYouListItem>();
  const inProject = (projectKey: string | undefined): { projectKey?: string } => (projectKey ? { projectKey } : {});
  const titleOf = (id: string, fallback?: string | null): string => formatIssueRef(id, titles.get(id) ?? fallback) ?? id;

  // Who waits, one item per issue or, without one, per agent or conversation.
  const waiting = new Map<string, PendingInputSubject[]>();
  for (const subject of sources.subjects) {
    const key = pendingInputItemKey(subject);
    waiting.set(key, [...(waiting.get(key) ?? []), subject]);
  }
  for (const [key, subjects] of waiting) {
    const subject = subjects[0]!;
    const issueId = subject.issueId?.toUpperCase();
    const projectKey = issueId ? projectOf.issue(issueId) : subject.source === 'conversation' ? projectOf.conversation(subject.agentId) : undefined;
    items.set(key, {
      key,
      kind: 'pending-input',
      title: issueId ? titleOf(issueId) : subject.conversationTitle ?? subject.agentId,
      ...subjectsAsk(subjects, NOTHING_RESOLVED),
      ...(issueId ? { issueId } : {}),
      ...inProject(projectKey),
      subjects,
    });
  }

  // What the issues themselves say, where nobody who waits and no decision stands for them.
  const subjectIds = new Set(sources.subjects.map((subject) => `${subject.source}:${subject.agentId}`));
  const decisions = sources.decisions.filter((decision) => decision.remote || !subjectIds.has(`${decision.source}:${decision.id}`));
  const decided = new Set(decisions.flatMap((decision) => decidedIssueId(decision) ?? []));
  // A held agent's blocked pane marks its issue too. The hold stands for that mark, but not for a failure that has its own row.
  const held = new Set(decisions.flatMap((decision) => decision.usageLimitHold?.entries ?? []).flatMap((entry) => entry.issueId?.toUpperCase() ?? []));
  const issueRows = new Map<string, FeedIssueRow>();
  const entries: FeedEntryRow[] = [];
  for (const row of sources.feedRows ?? []) {
    if (!row.needsYou) continue;
    if (row.kind === 'issue') issueRows.set(row.issueId.toUpperCase(), row);
    else entries.push(row);
  }
  const refusals = new Map(Object.entries(sources.derived).flatMap(([id, state]) => (state?.mergeRefusal ? [[id.toUpperCase(), state.mergeRefusal] as const] : [])));
  const needy = Object.entries(sources.derived).flatMap(([id, state]) => (state?.attention === 'needs-you' ? [id.toUpperCase()] : []));
  for (const id of new Set([...needy, ...issueRows.keys()])) {
    const row = issueRows.get(id);
    const refusal = refusals.get(id);
    const key = `issue:${id}`;
    const standing = items.get(key);
    if (standing) {
      if (row) items.set(key, { ...standing, row });
    } else if (!decided.has(id) && (row || !held.has(id))) {
      items.set(key, {
        key,
        kind: 'issue',
        title: titleOf(id, row?.title),
        // A refused merge says what to do; the Activity row only that it failed (PAN-7580).
        ask: refusal?.text ?? row?.summary ?? DEFAULT_ISSUE_ASK,
        ...(row ? { row, since: row.at } : {}),
        ...(refusal?.url && isParsableNeedsYouTarget(refusal.url) ? { target: refusal.url } : {}),
        issueId: id,
        ...inProject(projectOf.issue(id) ?? row?.projectKey ?? undefined),
      });
    }
  }

  // The Flywheel's requests: one item per row, keyed by its text (PAN-5684 D1). A row that names an
  // issue replaces the item of an issue that says no more than that it waits (D2).
  for (const row of sources.flywheelRows) {
    const key = `flywheel:${row.key}`;
    if (items.has(key)) continue;
    const issueId = flywheelRowIssueIds(row)[0];
    const placeholder = issueId ? items.get(`issue:${issueId}`) : undefined;
    if (placeholder?.kind === 'issue' && !placeholder.row) items.delete(placeholder.key);
    // A malformed target (bad input upstream) is treated as absent (review finding).
    const target = row.target && isParsableNeedsYouTarget(row.target) ? row.target : undefined;
    items.set(key, {
      key,
      kind: 'flywheel',
      // Without the issue's title, the row's own text says more than its id (#6158).
      title: !issueId ? 'Flywheel' : titles.get(issueId) ? titleOf(issueId) : row.label,
      ask: row.label,
      flywheel: row,
      ...(issueId ? { issueId, ...inProject(projectOf.issue(issueId)) } : {}),
      ...(target ? { target } : {}),
    });
  }

  // One item offers what the row offers: who waits, else the first decision.
  const rowTaken = new Set(sources.subjects.flatMap((subject) => subject.issueId?.toUpperCase() ?? []));
  for (const decision of decisions) {
    const key = `decision:${decision.id}`;
    if (items.has(key)) continue;
    const { agentRequest: request, agentQuestion: question } = decision;
    const stands = decidedIssueId(decision);
    // Only an id a project knows: a title may also hold names such as GPT-5 or UTF-8.
    const issueId = question ? questionIssueIds(question).find((id) => projectOf.issue(id) !== undefined) : stands;
    // D4: a conversation owner files under its own project, falling back to its issue; an agent owner files under its issue.
    const asker = request?.agentKind === 'conversation' ? request.agentId : question?.askerKind === 'conversation' ? question.askerId
      : decision.source === 'conversation' && decision.kinds.includes('connectionBroke') ? decision.id : undefined;
    const ofIssue = projectOf.issue(issueId ?? request?.issueId ?? '');
    const ofAsker = asker ? projectOf.conversation(asker) : undefined;
    const row = stands && !rowTaken.has(stands) ? issueRows.get(stands) : undefined;
    if (stands) rowTaken.add(stands);
    items.set(key, {
      key,
      kind: 'decision',
      title: decision.label,
      ask: decisionAsk(decision),
      decision,
      ...(row ? { row } : {}),
      ...(issueId ? { issueId } : {}),
      ...(decision.since ? { since: decision.since } : {}),
      ...inProject(request ? ofAsker ?? ofIssue : ofIssue ?? ofAsker),
    });
  }

  // System rows, except what a decision or a waiting agent already shows.
  const askerOf = new Map((sources.permissions ?? []).map((request) => [`entry:permission-request:${request.requestId}`, request.agentId]));
  const waitingIds = new Set(sources.subjects.map((subject) => subject.agentId));
  const shown = (entry: FeedEntryRow): boolean =>
    waitingIds.has(askerOf.get(entry.key) ?? '')
    || decisions.some(({ diskAlert, connectorRequest }) =>
      (diskAlert !== undefined && entry.family === 'disk') || (connectorRequest !== undefined && entry.key === `entry:connector-access-request:${connectorRequest.id}`));
  for (const entry of entries) {
    if (shown(entry)) continue;
    const condition = FEED_CONDITION_TITLES[entry.family];
    const { title, rest } = splitActivityMessage(entry.message);
    items.set(entry.key, { key: entry.key, kind: 'system', title: condition ?? title, ask: condition ? entry.message : rest, since: entry.at, entry });
  }

  return sorted([...items.values()]);
}

/** The Activity row tells only what these subjects ask: their permission request, or their question. */
function isAskItself(row: FeedIssueRow, subjects: readonly PendingInputSubject[]): boolean {
  if (row.alertId) return row.alertId.startsWith('permission-request:');
  return row.stage === 'needs-you'
    && subjects.some((subject) => subject.pendingAskUserQuestion?.questions?.some(({ question }) => feedQuestionText(question) === row.summary));
}

/** What the Activity row says besides what the item itself asks: a start that failed, a review that reached nobody. */
export function otherReason(item: Pick<NeedsYouListItem, 'row' | 'subjects'>): string | null {
  return item.row && !isAskItself(item.row, item.subjects ?? []) ? item.row.summary : null;
}

/** The item once nobody waits at it any more. The question was one thing; another reason on the same issue still stands. */
export function withoutSubjects(item: NeedsYouListItem): NeedsYouListItem[] {
  const ask = otherReason(item);
  if (!item.row || ask === null) return [];
  const { subjects: _, ...rest } = item;
  return [{ ...rest, kind: 'issue', ask, since: item.row.at }];
}

/** The list without what this tab answered or dismissed. It never adds an item. */
export function openNeedsYouItems(items: readonly NeedsYouListItem[], resolution: NeedsYouResolution): NeedsYouListItem[] {
  return sorted(items.flatMap((item): NeedsYouListItem[] => {
    if (!item.subjects) return [item];
    const subjects = item.subjects.filter((subject) => isSubjectUnresolved(subject, resolution));
    if (subjects.length > 0) {
      const { since: _, ...rest } = item;
      return [{ ...rest, ...subjectsAsk(subjects, resolution), subjects }];
    }
    return withoutSubjects(item);
  }));
}

/**
 * What this tab closed without an answer and still waits: the part of the list that a dismissal alone
 * took out. The issue's other reason stays with the list itself.
 */
export function dismissedNeedsYouItems(items: readonly NeedsYouListItem[], resolution: NeedsYouResolution): NeedsYouListItem[] {
  const answeredOnly = { ...resolution, dismissedSubjectIds: NOTHING_RESOLVED.dismissedSubjectIds, dismissedPlanSubjectIds: NOTHING_RESOLVED.dismissedPlanSubjectIds };
  return items.flatMap((item) => {
    const subjects = item.subjects?.filter((subject) => !isSubjectUnresolved(subject, resolution) && isSubjectUnresolved(subject, answeredOnly)) ?? [];
    if (subjects.length === 0) return [];
    const { row: _, ...rest } = item;
    return [{ ...rest, ...subjectsAsk(subjects, answeredOnly), subjects }];
  });
}

/**
 * The number that every surface shows: what has to be answered. Two agents that ask about one issue
 * are one entry with two rows, and count as two.
 */
export function countNeedsYou(items: readonly Pick<NeedsYouListItem, 'subjects'>[]): number {
  return items.reduce((count, item) => count + (item.subjects?.length ?? 1), 0);
}

/** True for what waits on a linked machine. The phone groups these, and each machine counts only its own (PAN-4839 D-8). */
export function isOnOtherMachine(item: NeedsYouListItem): boolean {
  return item.decision?.remote === true || item.decision?.unreachableMachine !== undefined;
}

/** True when an agent has stopped until this is answered. */
export function isBlockingItem(item: NeedsYouListItem): boolean {
  return item.subjects?.some((subject) => isBlockingDecision(subject.kinds)) ?? item.decision?.blocking ?? false;
}

/** What halts an agent comes first, for a list that is read from the top; each part keeps its order. */
export function blockingFirst<T extends NeedsYouListItem>(items: readonly T[]): T[] {
  return [...items.filter(isBlockingItem), ...items.filter((item) => !isBlockingItem(item))];
}
