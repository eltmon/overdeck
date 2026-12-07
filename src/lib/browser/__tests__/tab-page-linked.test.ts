import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import type { LinkedFailure } from '../network/linked-failures.js';
import { hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6047 WI-14 (§5.8): a linked tab's failed load names the machine and the recorded cause.

const LAPTOP = { kind: 'linked', environmentId: 'env-lap', label: 'laptop' } as const;

afterEach(async () => {
  await stopServerBrowser();
});

async function failedLoad(errorText: string, url: string, recorded: Record<string, LinkedFailure>, linked = true) {
  const harness = hostHarness({
    deps: {
      validateExecutionHost: (host) => host,
      linkedProxy: {
        portFor: async () => 1080,
        release: () => undefined,
        failureFor: (environmentId, host, port) => recorded[`${environmentId} ${host}:${port}`] ?? null,
      },
    },
  });
  const host = await harness.host();
  const opened = await Effect.runPromise(
    host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, ...(linked ? { executionHost: LAPTOP } : {}) }),
  );
  const context = linked ? harness.contexts.get('default@env-lap')! : harness.context;
  context.pagesOpened[0]!.fail(url, errorText);
  await settle();
  return (await Effect.runPromise(host.getTab(opened.tabId))).navStatus;
}

describe('linked tab load failures (PAN-6047)', () => {
  it('uses the failure recorded for the host and port', async () => {
    const status = await failedLoad('net::ERR_PROXY_CONNECTION_FAILED', 'http://localhost:3000/', {
      'env-lap localhost:3000': { code: 'connect_refused', message: 'Nothing is listening on localhost:3000 on laptop.', at: 1 },
    });
    expect(status).toMatchObject({ _tag: 'LoadFailed', code: -130, description: 'Nothing is listening on localhost:3000 on laptop.' });
  });

  it('says the machine could not be reached when nothing was recorded', async () => {
    const status = await failedLoad('net::ERR_SOCKS_CONNECTION_FAILED', 'http://localhost:3000/', {});
    expect(status).toMatchObject({ _tag: 'LoadFailed', code: -120, description: 'laptop could not be reached.' });
  });

  it('leaves other failures and local tabs unchanged', async () => {
    expect(await failedLoad('net::ERR_NAME_NOT_RESOLVED', 'http://nowhere.test/', {})).toMatchObject({ description: 'ERR_NAME_NOT_RESOLVED' });
    expect(await failedLoad('net::ERR_PROXY_CONNECTION_FAILED', 'http://localhost:3000/', {}, false)).toMatchObject({
      description: 'Overdeck blocks this address in its browser.',
    });
  });
});
