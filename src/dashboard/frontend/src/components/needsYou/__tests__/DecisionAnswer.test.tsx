/** How a Needs-you item is answered on its card (`queueItemKind`). */
import { describe, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../../lib/store';
import { queueItemKind } from '../DecisionAnswer';

const AT = '2026-12-05T10:00:00.000Z';
const item = (over: Partial<PendingInputSubject>): NeedsYouItem => ({
  key: 'agent:agent-pan-1', kind: 'pending-input', title: 'Do the thing', ask: 'Waiting on you', issueId: 'PAN-1', since: AT, open: vi.fn(),
  subject: { agentId: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', kinds: [], permissionRequestIds: [], since: AT, ...over },
});
const question = { pendingAskUserQuestion: { toolUseId: 'tool-1', askedAt: AT, questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }] }] } };
const plan = { pendingProposedPlan: { toolUseId: 'plan-tool', askedAt: AT, plan: '# Plan' } };

describe('queueItemKind', () => {
  it('names what the card answers', () => {
    expect(queueItemKind(item(question))).toBe('question');
    expect(queueItemKind(item(plan))).toBe('plan');
    expect(queueItemKind(item({ kinds: ['permission'], permissionRequestIds: ['req-1'] }))).toBe('permission');
    expect(queueItemKind(item({}))).toBe('open');
  });

  it('never answers a question or a plan under a terminal permission prompt (CodeRabbit)', () => {
    expect(queueItemKind(item({ ...question, permissionView: 'terminal' }))).toBe('open');
    expect(queueItemKind(item({ ...plan, permissionView: 'terminal' }))).toBe('open');
  });
});
