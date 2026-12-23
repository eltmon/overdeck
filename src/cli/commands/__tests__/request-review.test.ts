/** PAN-5868: a merged issue's refusal arrives as HTTP 200 with `success: false`; the CLI must not print it as a success. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startReviewPipeline } from '../done.js';
import { requestReviewCommand } from '../request-review.js';

const MESSAGE = 'PAN-5698 is already merged, and its open PR #5820 is on feature/pan-5698-followup.';

function answer(body: Record<string, unknown>, status = 200): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const printed = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join('\n');

describe('a refused review request for a merged issue', () => {
  it('pan review request prints the whole refusal without a success mark', async () => {
    answer({ success: false, alreadyMerged: true, message: MESSAGE });

    await requestReviewCommand('pan-5698', {});

    expect(printed()).toContain(MESSAGE);
    expect(printed()).not.toContain('✓');
  });

  it('pan done reports the review as not started, with the refusal', async () => {
    answer({ success: false, alreadyMerged: true, message: MESSAGE });

    expect(await startReviewPipeline('PAN-5698')).toEqual({ started: false, line: expect.stringContaining(`Review not started: ${MESSAGE}`) });
  });

  it('an accepted request still prints the success mark', async () => {
    answer({ success: true, queued: true, message: 'Verification started for PAN-5698' }, 202);

    await requestReviewCommand('PAN-5698', {});

    expect(printed()).toContain('✓ Verification started for PAN-5698');
  });
});

describe('pan review request --workspace (PAN-7003)', () => {
  const sent = () => {
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    return { body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> };
  };

  it('sends the worktree and branch with a credential', async () => {
    answer({ success: true, queued: true, message: 'started' }, 202);
    await requestReviewCommand('pan-9', { workspace: '/work/login', branch: 'PAN-9-login' });
    expect(sent().body).toMatchObject({ workspace: '/work/login', branch: 'PAN-9-login' });
    expect(Object.keys(sent().headers).length).toBeGreaterThan(1);
  });

  it('a plain request sends neither, as before', async () => {
    answer({ success: true, queued: true, message: 'started' }, 202);
    await requestReviewCommand('pan-9', {});
    expect(sent()).toEqual({ body: { source: 'pan-review-request' }, headers: { 'Content-Type': 'application/json' } });
  });
});
