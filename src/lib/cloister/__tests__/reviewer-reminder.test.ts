/** PAN-7335: a reviewer that ended its turn without a verdict gets one reminder. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import type { AgentState } from '../../agents/agent-state-read.js';
import { pipelineJournalPath, readPipelineJournal } from '../pipeline-journal.js';
import { remindReviewersWithoutVerdict } from '../reviewer-reminder.js';

const RUN = 'agent-pan-7177-review-f2d6cf0a';
const REVIEWER = 'agent-pan-7177-review';
const at = (time: string) => `2026-12-24T${time}Z`;
/** The journal of PAN-7177 up to the wait: verification passed 13:38:54, the reviewer stopped writing at 13:40:20. */
const REAL = [
  { at: at('13:33:58.852'), type: 'review.requested', issueId: 'PAN-7177', source: 'pan-review-request' },
  { at: at('13:34:04.647'), type: 'verification.started', issueId: 'PAN-7177', source: 'request-review', data: { head: 'f2d6cf0a' } },
  { at: at('13:38:54.896'), type: 'verification.passed', issueId: 'PAN-7177', source: 'request-review', data: { head: 'f2d6cf0a' } },
];
const DISPATCHED = at('13:38:57.000');
const LAST_WRITE = Date.parse(at('13:40:20.000'));
const later = (minutes: number) => LAST_WRITE + minutes * 60_000;

let workspace: string;
let pane: string;
let send: ReturnType<typeof vi.fn>;
let reviewer: Partial<AgentState>;

function journal(...more: Array<Record<string, unknown>>): void {
  writeFileSync(pipelineJournalPath(workspace), [...REAL, ...more].map((entry) => `${JSON.stringify({ issueId: 'PAN-7177', ...entry })}\n`).join(''));
}
const remind = (minutes: number, deps: Parameters<typeof remindReviewersWithoutVerdict>[2] = {}) => remindReviewersWithoutVerdict(later(minutes), {
  getInventory: async () => ({ backend: 'herdr', panes: [{ agentId: REVIEWER, state: pane }] }) as never,
  getAgentStatesFiltered: () => [reviewer as AgentState],
}, { transcriptActivityMs: async () => LAST_WRITE, currentRunId: async () => RUN, isPaused: () => false, connectionBroke: async () => false, send, ...deps });

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'reviewer-reminder-'));
  mkdirSync(join(workspace, '.overdeck'));
  pane = 'idle';
  send = vi.fn(async () => ({ ok: true }));
  reviewer = { id: REVIEWER, issueId: 'PAN-7177', role: 'review', workspace, reviewRunId: RUN, reviewDispatchedAt: DISPATCHED } as Partial<AgentState>;
  journal();
});
afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

describe('remindReviewersWithoutVerdict (PAN-7335)', () => {
  it('reminds the reviewer of PAN-7177 after 5 minutes instead of 50, once', async () => {
    expect(await remind(4)).toEqual([]);
    expect(await remind(5)).toEqual([`remindReviewersWithoutVerdict: reminded ${REVIEWER} after 5 min without a verdict`]);
    expect(await remind(6)).toEqual([]);
    expect(await remind(50)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    const [agentId, message] = send.mock.calls[0]!;
    expect(agentId).toBe(REVIEWER);
    expect(message).toContain('Do not wait for CI');
    expect(message).toContain(`--run-id "${RUN}"`);
    expect(readPipelineJournal(workspace).at(-1)).toMatchObject({ type: 'review.reminded', data: { runId: RUN, reviewer: REVIEWER } });
  });

  it.each([
    ['review.verdict', {}], ['review.verdict-held', {}], ['review.verdict-deferred', {}], ['review.verdict-refused', {}],
    ['review.aborted', {}], ['review.halted', {}], ['verification.failed', { failedCheck: 'typecheck' }],
  ])('leaves a dispatch alone that %s answered', async (type, data) => {
    journal({ at: at('13:41:00.000'), type, data: { runId: RUN, ...data } });
    expect(await remind(10)).toEqual([]);
  });

  it('leaves a reviewer alone whose connection to Claude broke, and reminds it once the break is over (PAN-7651)', async () => {
    expect(await remind(10, { connectionBroke: async () => true })).toEqual([]);
    expect(readPipelineJournal(workspace)).toHaveLength(REAL.length);
    expect(await remind(11)).toHaveLength(1);
  });

  it('still reminds when a CI test turned red, or an answer belongs to an earlier dispatch', async () => {
    journal({ at: at('13:20:00.000'), type: 'review.verdict', data: { runId: RUN } }, { at: at('13:41:00.000'), type: 'verification.failed', data: { via: 'ci' } });
    expect(await remind(10)).toHaveLength(1);
  });

  it('leaves a reviewer alone that works, waits on a person, never wrote, reads an old commit, asked a question, or is paused', async () => {
    for (const state of ['working', 'blocked', 'unknown']) {
      pane = state;
      expect(await remind(10), state).toEqual([]);
    }
    pane = 'done';
    expect(await remind(10, { transcriptActivityMs: async () => null })).toEqual([]);
    expect(await remind(10, { transcriptActivityMs: async () => Date.parse(DISPATCHED) - 1 })).toEqual([]);
    expect(await remind(10, { currentRunId: async () => 'agent-pan-7177-review-00000000' })).toEqual([]);
    expect(await remind(10, { isPaused: () => true })).toEqual([]);
    journal({ at: at('13:40:00.000'), type: 'operator.decision-requested', data: { questionId: 'od-1', agentId: REVIEWER, question: 'Which?', options: ['A', 'B'] } });
    expect(await remind(10)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('says when the reminder could not be sent', async () => {
    send.mockResolvedValue({ ok: false, failure: 'pane is gone' });
    expect(await remind(10)).toEqual([`remindReviewersWithoutVerdict: could not remind ${REVIEWER}: pane is gone`]);
  });

  it('reminds a convoy parent only when every lane has reported', async () => {
    journal({ at: at('13:39:00.000'), type: 'review.dispatched', data: { runId: RUN, reviewers: [`${REVIEWER}-security`, `${REVIEWER}-correctness`] } });
    const dir = join(workspace, '.pan', 'review', RUN);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'security.md'), 'ok');
    expect(await remind(10)).toEqual([]);
    writeFileSync(join(dir, 'correctness.md'), 'ok');
    expect(await remind(10)).toHaveLength(1);
  });
});
