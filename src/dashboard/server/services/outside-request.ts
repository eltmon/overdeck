/**
 * PAN-7796: a request from outside. A person asked Overdeck for something in a ticket or a chat and
 * waits for it, so everything one step of it asks belongs to that request: the limit of a start
 * (docs/GITHUB-STATE.md) counts none of it, and low-data mode does not refuse its reads.
 *
 * The work ends with `run`. Later comments come from the timers of the mirrors, which open their own.
 */
import { withGitHubEvent } from '../../../lib/github-quota/event.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';

export function asOutsideRequest<T>(subject: string, run: () => Promise<T>): Promise<T> {
  return withGitHubEvent('issue-write', subject, () => withNetworkLane('foreground', run));
}
