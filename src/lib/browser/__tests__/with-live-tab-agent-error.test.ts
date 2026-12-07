import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';

import { agentErrorAnswer } from '../../../dashboard/server/routes/browser-agent.js';
import { makeWithLiveTab } from '../agent-host-seams.js';
import { BrowserAgentError } from '../agent-refs.js';
import { toServerBrowserError } from '../host-errors.js';
import type { ServerTab } from '../host-types.js';

// PAN-6050 WI-28: an agent error thrown inside a live tab's work keeps its code and status
// (the real run answered 500 browser_operation_failed for a native tab's PDF refusal).

const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: toServerBrowserError });
const withLiveTab = makeWithLiveTab(attempt, async () => ({ tabId: 't1' }) as unknown as ServerTab);

const answerOf = async (work: () => Promise<unknown>) => {
  const exit = await Effect.runPromiseExit(withLiveTab('t1', work));
  return Exit.isSuccess(exit) ? { value: exit.value } : agentErrorAnswer(Cause.squash(exit.cause));
};

describe('withLiveTab and agent errors', () => {
  it('keeps a BrowserAgentError, so the route answers its own status', async () => {
    expect(await answerOf(async () => { throw new BrowserAgentError('browser_native_unsupported', 'Use a streamed tab.'); })).toEqual({
      status: 409,
      body: { error: 'browser_native_unsupported', message: 'Use a streamed tab.' },
    });
  });

  it('still maps any other failure to an operation failure, and returns a value', async () => {
    expect(await answerOf(async () => { throw new Error('boom'); })).toMatchObject({ status: 500, body: { error: 'browser_operation_failed' } });
    expect(await answerOf(async () => 7)).toEqual({ value: 7 });
  });
});
