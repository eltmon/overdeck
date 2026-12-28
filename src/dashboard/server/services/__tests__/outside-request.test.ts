/** PAN-7796: what Overdeck asks for a request from outside is work, and a person waits for it. */
import { afterEach, describe, expect, it } from 'vitest';

import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { currentNetworkLane, networkCall } from '../../../../lib/network/network-call.js';
import { asOutsideRequest } from '../outside-request.js';

afterEach(() => { resetDataModeForTests(); });

describe('a request from outside (PAN-7796)', () => {
  it('is work for its subject until it ends, and nothing after it is', async () => {
    const ended = Promise.withResolvers<void>();
    let after: Promise<unknown> | undefined;
    const during = await asOutsideRequest('acme/web#42', async () => {
      // As a follower that a chat handler leaves behind.
      after = ended.promise.then(() => currentGitHubEvent());
      return { kind: currentGitHubEvent()?.kind, subject: currentGitHubEvent()?.subject, lane: currentNetworkLane() };
    });
    expect(during).toEqual({ kind: 'issue-write', subject: 'acme/web#42', lane: 'foreground' });
    ended.resolve();
    expect(await after).toBeNull();
  });

  it('sends its reads in low-data mode', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    const read = () => networkCall({ host: 'acme.atlassian.net' }, async () => 'read');
    await expect(read()).rejects.toThrow('low-data mode is on');
    await expect(asOutsideRequest('WEB-1', read)).resolves.toBe('read');
  });
});
