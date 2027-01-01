/**
 * PAN-8185 WI-4: one person, one Overdeck, and the two screens they use it from. See docs/managed-bots/delivery.md.
 *
 * `JourneyManagedBotDelivery` draws the real pages: `BotsPage` as the desktop has it, or the whole phone app with `PhoneHome`. Both read one
 * `ManagedBotJourney`, a small Overdeck in memory. It starts as a fresh profile: no account, no bot, one project.
 *
 * Who asks decides what it answers, as the routes do: the operator sees everything, a teammate without access to a bot gets what an unknown
 * address gets, and a phone that was unpaired gets nothing at all. The same journey against the real server is
 * `tests/pan-8185-bot-journey.spec.ts`.
 */
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentQuestion, ManagedBotEntry, ManagedBotItem, ManagedBotJobEntry, ManagedBotJobPreview, ManagedBotWaitingEffect, ManagedBotWorkProgress } from '@overdeck/contracts';

import { DialogProvider } from '../../../DialogProvider';
import MobileApp from '../../../mobile/MobileApp';
import { BotsPage } from '../../BotsPage';

export const JOURNEY_AT = '2027-01-01T12:00:00.000Z';
const RUNTIME = { harness: 'claude-code' as const, model: 'claude-haiku-5-5', effort: 'high' as const };
const OPERATOR = { kind: 'operator' as const, id: 'env', label: 'You' };
const BOT = 'mb_doctor';
const CHAT = 'mbc_repair';

/** What only the operator may read. No page for somebody else may hold one of these. */
export const PRIVATE_WORDS = ['CI Doctor', 'Repair the calendar', 'Which release gets the repair?', 'The customer waits for it', 'Three checks failed at night', 'acme/site', 'calendar-tests'] as const;

export type JourneyViewer = 'operator' | 'teammate' | 'unpaired-phone';
export type JourneyDevice = 'desk' | 'phone';

const JOB: ManagedBotJobEntry = {
  id: 'ci-doctor', version: 1, kind: 'specialist', title: 'CI Doctor', role: 'operations', avatar: 'shield', purpose: 'Finds failed checks and says what broke.', isAcross: false, skills: [], questions: [],
  sources: ['Records of Overdeck', 'GitHub or GitLab'], when: 'every hour', inSteps: false,
};
const PREVIEW: ManagedBotJobPreview = {
  job: JOB, bot: { name: 'CI Doctor', handle: 'ci-doctor', runtime: RUNTIME, host: 'Desk' }, chosen: ['site'], projects: ['site'], missing: [], problems: [],
  sources: [
    { name: 'Records of Overdeck', reads: 'the state of the checks', required: true, state: 'ready', says: 'Overdeck has these records itself.', fix: null, link: null },
    { name: 'GitHub or GitLab', reads: 'the logs of a check', required: false, state: 'missing', says: 'GitHub or GitLab is not connected for site.', fix: 'After you have made the bot: connect it under Accounts.', link: null },
  ],
  skills: [], instructions: 'You find out why checks fail.', rule: { name: 'Look for failed checks', task: 'Look which checks fail now.', when: 'every hour', actions: ['suggest items'] },
  first: { example: 'Main is red since commit 3f9c2ab.', evidence: [{ title: 'site: change the header', says: 'Failed: test at commit 4f1c2ab.', url: 'https://github.com/example/site/pull/9' }], isPartial: false },
  cost: { runsPerMonth: 720, usdPerRun: 0.01, price: { input: 1, output: 5 } }, playbook: null,
};
const QUESTION = {
  id: 'q-release', title: 'Which release gets the repair?', context: 'The customer waits for it.', choices: [{ label: 'This one', effect: 'It goes out today.' }, { label: 'The next one', effect: 'It is tested for a week.' }],
  recommended: null, careful: false, allowFreeAnswer: false, link: null, askerKind: 'conversation', askerId: 'mbot-doctor', askerLabel: 'CI Doctor', askerEnded: false, issueId: null, askedAt: JOURNEY_AT, status: 'open', answer: null, lastError: null,
} as unknown as AgentQuestion;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const unknown = (what: string): Response => json({ error: `There is no such ${what}.`, code: `unknown-${what}` }, 404);

export class ManagedBotJourney {
  viewer: JourneyViewer = 'operator';
  /** Every request, and the ones that changed something. */
  readonly asked: string[] = [];
  readonly changes: { path: string; body: Record<string, unknown> }[] = [];
  private bots: ManagedBotEntry[] = [];
  private items: ManagedBotItem[] = [];
  private work: ManagedBotWorkProgress[] = [];
  private questions: AgentQuestion[] = [];
  private waiting: ManagedBotWaitingEffect[] = [];
  private receipts: object[] = [];

  readonly addresses = { job: `?bot=${BOT}&view=work&work=mbw_repair`, item: '?view=items&item=mbi_repair', step: '?view=approvals&step=mbe_reply', chat: `?bot=${BOT}&chat=${CHAT}` };

  /** The bot took a job, has a worker on it, asks a question, and one of its steps waits for a yes. */
  startJob(): void {
    const chat = { id: CHAT, title: 'Repair the calendar' };
    this.questions = [QUESTION];
    this.items = [{
      detail: 'full', id: 'mbi_repair', botId: BOT, botName: 'CI Doctor', title: 'Repair the calendar', state: 'needs-you', version: 2, urgent: false, dueAt: null, projectKey: 'site', owner: OPERATOR, mine: true,
      assignee: { kind: 'bot', id: BOT, name: 'CI Doctor' }, chat, thread: null, event: null, issue: { id: 'SITE-12', state: null }, pullRequest: null, workers: [], evidence: [], destinations: [], wait: null,
      decision: { kind: 'question', id: QUESTION.id, title: QUESTION.title, context: QUESTION.context, choices: QUESTION.choices, recommended: null, allowFreeAnswer: false, yours: true },
      dependencies: [{ kind: 'question', ref: QUESTION.id, state: 'waits for the operator' }], undelivered: null, createdAt: JOURNEY_AT, updatedAt: JOURNEY_AT,
    } as unknown as ManagedBotItem];
    this.work = [{
      work: { id: 'mbw_repair', botId: BOT, target: { kind: 'issue', ref: 'acme/site#12', url: null, repository: 'acme/site', number: 12 }, projectKey: 'site', issueId: 'SITE-12', mode: 'change', route: 'chat', chatId: CHAT, agentId: null, workers: true, track: true, createdAt: JOURNEY_AT },
      state: 'open', startedAt: JOURNEY_AT, stoppedAt: null, issue: { id: 'SITE-12', state: null }, agent: null, repositories: [], pullRequests: [], open: [],
      tasks: [{ name: 'calendar-tests', state: 'done', code: null, after: [], workerId: 'agent-site-12-w1', branch: 'feature/site-12-w1', repo: null, report: { status: 'done', text: 'All 14 tests pass' }, costUsd: null, transcript: null, helpers: [] }],
    } as unknown as ManagedBotWorkProgress];
    this.waiting = [{
      effect: { id: 'mbe_reply', jobId: 'mbj_1', botId: BOT, hostId: 'env', action: 'reply', resource: 'thread', args: '{"text":"Three checks failed at night"}', revision: null, status: 'waiting', code: null, digest: 'd', createdAt: JOURNEY_AT, expiresAt: '2027-01-02T12:00:00.000Z' },
      hostLabel: 'Desk', projectKey: 'site', principal: OPERATOR, source: 'dashboard', grant: null, chain: [{ jobId: 'mbj_1', botId: BOT, botName: 'CI Doctor' }], tool: null, chatId: CHAT,
    } as unknown as ManagedBotWaitingEffect];
  }

  /** Nobody decided in time. The record keeps that, and not what the step would have said. */
  letStepExpire(): void {
    this.waiting = [];
    this.receipts = [{ seq: 1, at: JOURNEY_AT, botId: BOT, jobId: 'mbj_1', effectId: 'mbe_reply', kind: 'effect', outcome: 'expired', code: 'expired', principal: { kind: 'overdeck', id: 'overdeck', label: 'Overdeck' }, action: 'reply' }];
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input), 'http://localhost');
    const isRead = (init?.method ?? 'GET') === 'GET';
    this.asked.push(pathname);
    if (this.viewer === 'unpaired-phone') return json({ error: 'Unauthorized' }, 401);
    const mayRead = this.viewer === 'operator';
    const path = pathname.replace('/api/managed-bots', '');
    if (!isRead) return this.change(pathname, JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>, mayRead);
    if (pathname === '/api/questions') return mayRead ? json({ questions: this.questions, endedIds: [] }) : json({ error: 'Forbidden' }, 403);
    if (pathname === '/api/conversations' || pathname === '/api/registered-projects') return json([]);
    if (path === pathname) return json({ error: `no route ${pathname}` }, 404);
    const one = /^\/(chats|items|work)\/(.+)$/.exec(path);
    if (one) return this.one(one[1]!, one[2]!, mayRead);
    switch (path) {
      case '': return json({ bots: mayRead ? this.bots : [], mayManage: mayRead });
      case '/library': return json({ jobs: [JOB], bots: [] });
      case '/authority': return mayRead ? json({ bots: this.bots, waiting: this.waiting, grants: [], mayAdminister: true, receipts: this.receipts }) : json({ error: 'Forbidden' }, 403);
      case '/chats': return json({ chats: mayRead && this.work.length > 0 ? [this.chat()] : [] });
      case '/items': return json({ items: mayRead ? this.items : [] });
      case '/work': return json({ work: mayRead ? this.work : [] });
      case '/rooms': return json({ rooms: [], unreachable: [], mayCreate: mayRead });
      case '/rules': return json({ rules: [] });
      case '/layout': return json({ layout: { folders: [], places: [], pins: [] }, revision: 0 });
      default: return json({ error: `no route ${pathname}` }, 404);
    }
  };

  private chat() {
    return { id: CHAT, botId: BOT, kind: 'side', title: 'Repair the calendar', projectKey: 'site', runtime: RUNTIME, mine: true, closedAt: null, unread: 0, lastMessageAt: JOURNEY_AT, adoptedConversation: null, session: null, revision: 1 };
  }

  private one(kind: string, id: string, mayRead: boolean): Response {
    if (kind === 'chats') {
      const message = { id: 'mbm_1', seq: 1, from: 'bot', author: 'CI Doctor', mine: false, text: 'Three checks failed at night.', files: [], status: 'answered', code: null, attempt: 0, at: JOURNEY_AT };
      return mayRead && id === CHAT && this.work.length > 0 ? json({ chat: this.chat(), messages: [message], hasMore: false, members: [] }) : unknown('chat');
    }
    if (kind === 'items') {
      const item = mayRead ? this.items.find((entry) => entry.id === id) : undefined;
      return item ? json({ item, history: [] }) : unknown('item');
    }
    const work = mayRead ? this.work.find((entry) => entry.work.id === id) : undefined;
    return work ? json({ work }) : unknown('work');
  }

  private change(path: string, body: Record<string, unknown>, mayChange: boolean): Response {
    if (path.endsWith('/library/ci-doctor/preview')) return json(PREVIEW);
    if (!mayChange) return json({ error: 'Forbidden' }, 403);
    this.changes.push({ path, body });
    if (path.endsWith('/library/ci-doctor/create')) {
      this.bots = [{
        kind: 'managed', id: BOT, qualifiedId: `env/${BOT}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: 'ci-doctor', name: 'CI Doctor', purpose: JOB.purpose, avatar: 'shield', runtime: RUNTIME, projects: ['site'],
        skills: [], status: 'active', revision: 1, createdAt: JOURNEY_AT, updatedAt: JOURNEY_AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0,
      }];
      return json({ bot: this.bots[0], ruleId: 'mbr_1', problems: [], replayed: false }, 201);
    }
    if (path === `/api/questions/${QUESTION.id}/answer`) {
      this.questions = [];
      this.items = this.items.map((item) => ({ ...item, state: 'working', decision: null, dependencies: [], version: item.version + 1 }));
      return json({ id: QUESTION.id, status: 'received' });
    }
    return json({ error: `no route ${path}` }, 404);
  }
}

/** One screen of that person. A new one has read nothing yet, as a page that was just opened. */
export function JourneyManagedBotDelivery({ device, at }: { device: JourneyDevice; at: string }) {
  const [client] = useState(() => {
    window.history.replaceState(null, '', at);
    return new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  return (
    <QueryClientProvider client={client}>
      <DialogProvider>{device === 'desk' ? <BotsPage /> : <MobileApp />}</DialogProvider>
    </QueryClientProvider>
  );
}
