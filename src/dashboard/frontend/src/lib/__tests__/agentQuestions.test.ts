/** PAN-7201: how a question joins the shared Needs-you list. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { useAgentQuestionDialogStore } from '../agentQuestionDialogStore';
import { type AgentQuestion, fetchAgentQuestions, namedQuestionIds, postAgentQuestion, questionIssueIds } from '../agentQuestions';
import { buildNeedsYouItems } from '../selectors/needsYou';
import { agentQuestionDecisions } from '../useDecisions';

const QUESTION: AgentQuestion = {
  id: 'q-0000000a', askerKind: 'conversation', askerId: 'conv-flywheel', askerLabel: 'Flywheel', askerEnded: false, issueId: null,
  title: 'Close PAN-12?', context: 'All its items shipped.', choices: [{ label: 'Close', effect: 'x' }, { label: 'Keep', effect: 'y' }],
  recommended: 0, careful: false, link: null, allowFreeAnswer: true, askedAt: '2026-12-24T08:00:00.000Z', status: 'open', answer: null, lastError: null,
};

function items(decisions: ReturnType<typeof agentQuestionDecisions>, flywheelRows: Array<{ key: string; text: string; label: string }> = [], issueTitles = new Map<string, string>()) {
  return buildNeedsYouItems({
    // The asker itself waits on something else: the question must not fold into that item.
    subjects: [{ agentId: 'conv-flywheel', source: 'conversation', kinds: ['askUserQuestion'], permissionRequestIds: [], since: '' }],
    resolution: { answeredToolUseIds: new Set(), dismissedSubjectIds: new Set(), resolvedPlanToolUseIds: new Set(), dismissedPlanSubjectIds: new Set() },
    derived: {}, flywheelRows, decisions, issueTitles,
    projectOf: { issue: (id: string) => (id.startsWith('PAN-') ? 'overdeck' : undefined), conversation: () => 'home' } as never,
  });
}

describe('agent questions in Needs you', () => {
  it('is its own item, filed under the issue its title names, and opens the dialog', () => {
    const item = items(agentQuestionDecisions([QUESTION])).find((i) => i.key === 'decision:q-0000000a');
    expect(item).toMatchObject({ title: 'Close PAN-12?', ask: 'All its items shipped.', issueId: 'PAN-12', projectKey: 'overdeck' });
    item?.open();
    expect(useAgentQuestionDialogStore.getState().questionId).toBe('q-0000000a');
  });

  it('files a question about no issue under the project of the conversation that asked', () => {
    const [decision] = agentQuestionDecisions([{ ...QUESTION, title: 'Which model?' }]);
    expect(decision.blocking).toBe(false);
    const item = items([decision]).find((i) => i.key === 'decision:q-0000000a');
    expect(item).toMatchObject({ projectKey: 'home' });
    expect(item?.issueId).toBeUndefined();
  });

  it('files under the first id a project knows, not under a name that looks like one', () => {
    const item = items(agentQuestionDecisions([{ ...QUESTION, title: 'Move to GPT-5 for PAN-12?' }])).find((i) => i.key === 'decision:q-0000000a');
    expect(item).toMatchObject({ issueId: 'PAN-12', projectKey: 'overdeck' });
  });

  it('knows which questions a Flywheel item names, open or ended, and leaves an unknown id alone', () => {
    const feed = { questions: [QUESTION], endedIds: ['q-0000000b'] };
    expect(namedQuestionIds('Close PAN-12? (q-0000000a)', feed)).toEqual(['q-0000000a']);
    expect(namedQuestionIds('Old one (q-0000000b)', feed)).toEqual(['q-0000000b']);
    expect(namedQuestionIds('Never asked (q-0000000c)', feed)).toEqual([]);
  });

  it('counts the asker issue and each issue in the title once', () => {
    expect(questionIssueIds({ issueId: 'pan-12', title: 'PAN-12 or PAN-13 first?' })).toEqual(['PAN-12', 'PAN-13']);
  });

  it('titles a Flywheel item with its text when the issue has no title (#6158)', () => {
    const row = { key: 'k', text: 'accept and close epic PAN-5848', label: 'accept and close epic PAN-5848' };
    expect(items([], [row]).find((i) => i.kind === 'flywheel')?.title).toBe('accept and close epic PAN-5848');
    expect(items([], [row], new Map([['PAN-5848', 'Resources']])).find((i) => i.kind === 'flywheel')?.title).toContain('Resources');
  });

  it('waits two minutes for an answer, which may first start a conversation, and not for a dismissal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    expect(await postAgentQuestion('q-0000000a', 'answer', { answer: 'Close' })).toBeNull();
    expect(await postAgentQuestion('q-0000000a', 'dismiss')).toBeNull();
    expect(timeout.mock.calls).toEqual([[120_000], [20_000]]);
    timeout.mockRestore();
    vi.unstubAllGlobals();
  });

  it('keeps the last rows when a read fails, by throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 500 })));
    await expect(fetchAgentQuestions()).rejects.toThrow('500');
    vi.unstubAllGlobals();
  });
});
