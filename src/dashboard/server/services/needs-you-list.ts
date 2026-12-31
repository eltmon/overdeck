/**
 * needs-you-list (PAN-7283) — the one "Needs you" list, built on the server.
 *
 * `buildNeedsYouList` in the contracts owns the rules; this module gives it what it needs. Eleven of the
 * sources are the watched feeds of `needs-you-state.ts`. The others are read here: agents and issue
 * states, the Flywheel's requests, the Activity rows that need a person, managed bots with a step to
 * approve (PAN-8187, the bot's name only), and five status answers.
 * They are a set of their own, because a feed that does not answer sends every page back to polling,
 * and one of these must never do that.
 *
 * The list is built when it is asked for, from what that caller may read: a budget hold that a phone
 * may not see must not hide the issue row it stands for. While a visible page watches
 * (`retainNeedsYouList`, held with `pan.subscribePageStatus`), a change of these sources raises the
 * revision of `needs-you-state.ts`, so one `needs_you.changed` tells the page about either kind. A
 * hidden page holds nothing and does not ask for the list, so nothing is read or built for it. The
 * Live Activity asks all day; without a page it takes answers up to 15 s old (`background`).
 *
 * A source that fails keeps its last answer: a failed read is no evidence that nothing waits. One that
 * never answered is named in `missing`.
 */
import {
  type AgentQuestionFeed,
  agentPendingInputSubjects,
  type BackendRestartRecoverySnapshot,
  buildNeedsYouList,
  composeFeed,
  type ConversationPendingInputRow,
  conversationPendingInputSubjects,
  type DerivedIssueState,
  type DiskAlertSnapshot,
  type DomainEvent,
  feedDecisions,
  type FeedRow,
  type FleetNeedsYou,
  type FlywheelNeedsYouRow,
  flywheelNeedsYouRows,
  type GitHubAppGap,
  type HarnessAutoUpdateSnapshot,
  namedQuestionIds,
  nearLimitWindows,
  type NeedsYouDecisionFeeds,
  type NeedsYouListItem,
  type NeedsYouProjects,
  needsYouTick,
  type PendingInputSubject,
  type PlanHomeDriftSnapshot,
  type PlanUsageSnapshot,
  subjectsBesideHold,
  type ConnectionBreakSnapshot,
  type UsageLimitHoldSnapshot,
} from '@overdeck/contracts';

import { resolveEffectiveProjectKey } from '../../../lib/conversations/effective-project.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listProjectsSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { getEventStore } from '../event-store.js';
import { readAgentWaitFacts } from './agent-snapshots-access.js';
import { cachedIssueTitle } from './cached-issue-title.js';
import { bumpNeedsYouRevision, type NeedsYouFeedName, type NeedsYouFeeds, readNeedsYouFeeds } from './needs-you-state.js';
import { diskAlertChangeKey } from './page-status.js';
import { createWatchedReads, type WatchedSource } from './watched-reads.js';

export interface NeedsYouInputs {
  waiting: { subjects: PendingInputSubject[]; permissions: Array<{ requestId: string; agentId: string }> };
  /** Only the issues that need the operator. */
  issues: Record<string, Pick<DerivedIssueState, 'attention' | 'mergeRefusal' | 'operatorPush'>>;
  activity: FeedRow[];
  managedBots: FeedRow[];
  flywheel: FlywheelNeedsYouRow[];
  diskAlert: DiskAlertSnapshot;
  harnessAutoUpdate: HarnessAutoUpdateSnapshot;
  planHomeDrift: PlanHomeDriftSnapshot;
  githubApp: GitHubAppGap;
  planUsage: { snapshot: PlanUsageSnapshot | null; warnPercent: number };
}
export type NeedsYouInputName = keyof NeedsYouInputs;

/** The route that shows the same facts; who may read it may have them in the list. Agents and issue states need no more than the list itself. */
export const NEEDS_YOU_INPUT_ROUTES: Record<NeedsYouInputName, string | null> = {
  waiting: null,
  issues: null,
  activity: '/api/activity/feed',
  managedBots: '/api/managed-bots/authority',
  flywheel: '/api/flywheel/status',
  diskAlert: '/api/disk-alert',
  harnessAutoUpdate: '/api/harness-auto-update',
  planHomeDrift: '/api/plan-homes/drift',
  githubApp: '/api/github/app',
  planUsage: '/api/plan-usage',
};
const INPUT_NAMES = Object.keys(NEEDS_YOU_INPUT_ROUTES) as NeedsYouInputName[];

/** The routes and services are imported on first use: they import services that import this module's callers. */
const inputSources: Record<NeedsYouInputName, WatchedSource> = {
  waiting: {
    read: (): NeedsYouInputs['waiting'] => {
      const { agents, permissions } = readAgentWaitFacts();
      return {
        subjects: agentPendingInputSubjects(agents, permissions),
        permissions: permissions.map(({ requestId, agentId }) => ({ requestId, agentId })),
      };
    },
  },
  issues: {
    read: async (): Promise<NeedsYouInputs['issues']> => {
      const { getSharedIssueService } = await import('./issue-service-singleton.js');
      return Object.fromEntries(getSharedIssueService().listDerivedStates().flatMap(({ issueId, attention, mergeRefusal, operatorPush }) =>
        (attention === 'needs-you' || operatorPush ? [[issueId, { attention, operatorPush, ...(mergeRefusal ? { mergeRefusal } : {}) }]] : [])));
    },
  },
  activity: {
    read: async (): Promise<NeedsYouInputs['activity']> => {
      const { activityFeedRows } = await import('./activity-feed-projection.js');
      return [...composeFeed(await activityFeedRows(), { now: Date.now() }).needsYou];
    },
  },
  managedBots: { read: async (): Promise<NeedsYouInputs['managedBots']> => (await import('./needs-you-feed.js')).managedBotNeedsYouRows() },
  // Read from a transcript, so no more often than a page used to ask for it.
  flywheel: {
    everyMs: 30_000,
    read: async (): Promise<NeedsYouInputs['flywheel']> => {
      const [{ deriveFlywheelStatus }, { serverFlywheelStatusDeps }] = await Promise.all([
        import('../../../lib/flywheel/derive-status.js'),
        import('../routes/flywheel.js'),
      ]);
      const tick = needsYouTick(await deriveFlywheelStatus({ deps: serverFlywheelStatusDeps() }));
      return tick ? flywheelNeedsYouRows(tick) : [];
    },
  },
  diskAlert: {
    everyMs: 10_000,
    changeKey: (data: DiskAlertSnapshot) => diskAlertChangeKey(data),
    read: async (): Promise<DiskAlertSnapshot> => (await import('./disk-alert-service.js')).getDiskAlertSnapshot(),
  },
  harnessAutoUpdate: {
    everyMs: 60_000,
    read: async (): Promise<HarnessAutoUpdateSnapshot> => (await import('./harness-auto-update-service.js')).getHarnessAutoUpdateSnapshot(),
  },
  // In memory, and read each time, so that a repair takes its item away at once.
  planHomeDrift: { read: async (): Promise<PlanHomeDriftSnapshot> => (await import('./plan-home-drift-service.js')).planHomeDriftSnapshot() },
  githubApp: { everyMs: 60_000, read: async (): Promise<GitHubAppGap> => (await import('./github-app-check-service.js')).gitHubAppCheckSnapshot() },
  planUsage: {
    everyMs: 60_000,
    // The percentages move on every refresh; the list shows only windows near their limit.
    changeKey: ({ snapshot, warnPercent }: NeedsYouInputs['planUsage']) =>
      nearLimitWindows(snapshot, warnPercent).map(({ id, window }) => [id, Math.round(window.usedPercent)]),
    read: async (): Promise<NeedsYouInputs['planUsage']> => {
      const [{ getPlanUsageSnapshot }, { readPlanUsageConfig }] = await Promise.all([
        import('./plan-usage-service.js'),
        import('../../../lib/plan-usage/config.js'),
      ]);
      return { snapshot: getPlanUsageSnapshot(), warnPercent: readPlanUsageConfig().warnPercent };
    },
  },
};

/** Which source an event can change. The regular check finds a change without it. */
const WAKES: Partial<Record<DomainEvent['type'], NeedsYouInputName>> = {
  'agent.created': 'waiting',
  'agent.stopped': 'waiting',
  'agent.enrichment_changed': 'waiting',
  'agent.permission_requested': 'waiting',
  'agent.permission_resolved': 'waiting',
  'issue_state.changed': 'issues',
  'activity.feed_row': 'activity',
};

export interface NeedsYouListAnswer {
  items: NeedsYouListItem[];
  /** Sources this caller may read that have not answered yet, so an item can be missing. */
  missing: string[];
}

export interface NeedsYouListDeps {
  sources: Record<NeedsYouInputName, WatchedSource>;
  readFeeds: (wanted?: number, restMs?: () => number) => Promise<NeedsYouFeeds>;
  /** A source changed: tell the pages. */
  changed: () => void;
  titleOf: (issueId: string) => string | undefined;
  projects: () => NeedsYouProjects;
}

/**
 * How long an answer is good enough for a `background` reader, which asks all day while no page is open
 * (the Live Activity, whose sender passes a change on at most every 15 s). The Flywheel's status is the
 * dearest source.
 */
const BACKGROUND_REST_MS = 15_000;
const BACKGROUND_FLYWHEEL_REST_MS = 5 * 60_000;

/** What one caller may read. */
export interface NeedsYouReader {
  feed(name: NeedsYouFeedName): boolean;
  input(name: NeedsYouInputName): boolean;
}

export function createNeedsYouList(deps: NeedsYouListDeps) {
  const lastFeeds: Partial<Record<NeedsYouFeedName, unknown>> = {};
  const lastInputs: Partial<NeedsYouInputs> = {};
  const inputs = createWatchedReads(
    'needs-you list',
    Object.fromEntries(INPUT_NAMES.map((name) => [name, {
      ...deps.sources[name],
      read: async () => {
        try {
          const data = await deps.sources[name].read();
          Object.assign(lastInputs, { [name]: data });
          return data;
        } catch (error) {
          if (!(name in lastInputs)) throw error;
          return lastInputs[name];
        }
      },
    }])) as Record<NeedsYouInputName, WatchedSource>,
    deps.changed,
  );

  const build = (reader: NeedsYouReader): NeedsYouListItem[] => {
    const input = <N extends NeedsYouInputName>(name: N): NeedsYouInputs[N] | undefined => (reader.input(name) ? (lastInputs as Partial<NeedsYouInputs>)[name] : undefined);
    const feed = <T>(name: NeedsYouFeedName): T | undefined => (reader.feed(name) ? lastFeeds[name] as T | undefined : undefined);
    const waiting = input('waiting');
    const questions = feed<AgentQuestionFeed>('questions');
    const hold = feed<UsageLimitHoldSnapshot>('usageLimitHold');
    const conversations = feed<ConversationPendingInputRow[]>('pendingInput');
    const titles = { get: (issueId: string) => deps.titleOf(issueId.toUpperCase()) };
    const decisionFeeds: NeedsYouDecisionFeeds = {
      fleet: feed<FleetNeedsYou>('fleet'),
      agentRequests: feed<{ requests: NeedsYouDecisionFeeds['agentRequests'] }>('agentRequests')?.requests,
      questions: questions?.questions,
      mcpSignIns: feed<{ approvals: NeedsYouDecisionFeeds['mcpSignIns'] }>('mcpSignIns')?.approvals,
      connectorRequests: feed<{ requests: NeedsYouDecisionFeeds['connectorRequests'] }>('connectorRequests')?.requests,
      connectorNotices: feed<{ notices: NeedsYouDecisionFeeds['connectorNotices'] }>('connectorNotices')?.notices,
      chatPlaces: feed<{ places: NeedsYouDecisionFeeds['chatPlaces'] }>('chatPlaces')?.places,
      budgetHolds: feed<{ holds: NeedsYouDecisionFeeds['budgetHolds'] }>('budgetHolds')?.holds,
      usageLimitHold: hold,
      connectionBreaks: feed<ConnectionBreakSnapshot>('connectionBreaks'),
      backendRestart: feed<BackendRestartRecoverySnapshot>('backendRestart'),
      diskAlert: input('diskAlert'),
      harnessAutoUpdate: input('harnessAutoUpdate'),
      planHomeDrift: input('planHomeDrift'),
      githubApp: input('githubApp'),
      planUsage: input('planUsage'),
      derived: input('issues'),
    };
    return buildNeedsYouList({
      subjects: subjectsBesideHold([...(waiting?.subjects ?? []), ...conversationPendingInputSubjects(Array.isArray(conversations) ? conversations : [])], hold),
      decisions: feedDecisions(decisionFeeds, titles),
      derived: input('issues') ?? {},
      // An item that names a question is left out: the question's own card stands for it (PAN-7201).
      flywheelRows: (input('flywheel') ?? []).filter((row) => !questions || namedQuestionIds(row.text, questions).length === 0),
      feedRows: [...(input('activity') ?? []), ...(input('managedBots') ?? [])],
      permissions: waiting?.permissions,
      titles,
      projectOf: deps.projects(),
    });
  };

  return {
    /** The list for one caller, and the feeds it was built from. `wanted` is the revision an event named. */
    async read(reader: NeedsYouReader, wanted?: number, pace?: 'background'): Promise<NeedsYouListAnswer & { feeds: NeedsYouFeeds }> {
      // Watched sources were just checked, and an event about them has been sent only after that.
      const [feeds] = await Promise.all([
        deps.readFeeds(wanted, pace && (() => BACKGROUND_REST_MS)),
        inputs.read(wanted === undefined ? undefined : inputs.revision(), pace && ((name) => (name === 'flywheel' ? BACKGROUND_FLYWHEEL_REST_MS : BACKGROUND_REST_MS))),
      ]);
      // PAN-7881: messages of other people are a list of their own, and never part of this one.
      const { toApprove: _apart, ...own } = feeds.feeds;
      Object.assign(lastFeeds, own);
      return {
        feeds,
        items: build(reader),
        missing: [
          ...feeds.unanswered.filter((name) => name !== 'toApprove' && !(name in lastFeeds) && reader.feed(name)),
          ...INPUT_NAMES.filter((name) => !(name in lastInputs) && reader.input(name)),
        ],
      };
    },
    retain: inputs.retain,
    wake: inputs.wake,
  };
}

function registeredProjects(): NeedsYouProjects {
  const projects = listProjectsSync();
  const config = { projects: Object.fromEntries(projects.map(({ key, config: project }) => [key, project])) };
  return {
    issue: (issueId) => resolveProjectFromIssueSync(issueId, [], config)?.projectKey,
    conversation: (name) => {
      const conversation = getConversationByName(name);
      return conversation ? resolveEffectiveProjectKey(conversation, projects) ?? undefined : undefined;
    },
  };
}

const list = createNeedsYouList({
  sources: inputSources,
  readFeeds: (wanted, restMs) => readNeedsYouFeeds(wanted, restMs),
  changed: () => bumpNeedsYouRevision(),
  titleOf: (issueId) => cachedIssueTitle(issueId),
  projects: registeredProjects,
});

export const readNeedsYouList = list.read;
export const wakeNeedsYouList = list.wake;

let hearsEvents = false;

/** Check the list's own sources until the returned release is called: a page that a person can see asks for it. */
export function retainNeedsYouList(): () => void {
  if (!hearsEvents) {
    hearsEvents = true;
    getEventStore().subscribe((event) => {
      const name = WAKES[event.type as DomainEvent['type']];
      if (name) list.wake(name);
    });
  }
  return list.retain();
}
