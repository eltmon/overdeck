/**
 * PAN-7978: runs a work start and records how it went (`issue.start`), so that every tab can say it, also after a
 * reload. The start is not cut off when the browser that asked for it leaves.
 */
import { Cause, Effect } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';

import { EventStoreService } from '../../services/domain-services.js';
import { appendIssueStart, startErrorText } from '../../services/issue-start.js';
import { afterAgentStart } from './spawn-helpers.js';

interface StartAnswer { error?: unknown; code?: unknown; startingContainers?: unknown }

const readAnswer = (response: HttpServerResponse.HttpServerResponse) => Effect.promise(
  () => HttpServerResponse.toWeb(response).json().then((body) => (body ?? {}) as StartAnswer, (): StartAnswer => ({})),
);

export function recordIssueStart<E, R>(
  issueId: string,
  run: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | EventStoreService> {
  return Effect.gen(function* () {
    const eventStore = yield* EventStoreService;
    const record = (phase: 'accepted' | 'ended' | 'failed', reason?: string) =>
      appendIssueStart(eventStore, { issueId, step: 'work', phase, ...(reason === undefined ? {} : { reason }) });

    yield* record('accepted');
    const response = yield* run.pipe(Effect.tapCause((cause) => record('failed', startErrorText(Cause.squash(cause)))));
    const answer = yield* readAnswer(response);
    if (answer.startingContainers === true) return response; // The background job records the end.
    if (response.status === 409 && answer.code === 'AGENT_START_IN_FLIGHT') {
      // The first start still runs. It may be one that keeps no record, so its end also ends this one.
      afterAgentStart(`agent-${issueId.toLowerCase()}`, () => { Effect.runFork(record('ended')); });
    } else if (response.status < 400 || response.status === 409) {
      yield* record('ended'); // A 409 asks the person who clicked something; the start did not fail.
    } else {
      yield* record('failed', typeof answer.error === 'string' ? answer.error : `The start was refused (${response.status}).`);
    }
    return response;
  }).pipe(Effect.uninterruptible);
}
