/** PAN-7881 D-18: "somebody else can write" is true only for a service whose messages wait. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const installs = vi.hoisted(() => ({ rows: [] as unknown[] | null }));
vi.mock('../integration-installs.js', () => ({ currentIntegrationInstalls: () => ({ peek: () => installs.rows }) }));

const { othersCanWrite } = await import('../approval-gate-facts.js');

const install = (provider: string, ...people: string[]) => ({ provider, installer: { id: 'U1', name: 'Ed' }, allowlist: people.map((id) => ({ id, name: id })) });

describe('othersCanWrite', () => {
  beforeEach(() => { installs.rows = []; });

  it.each([
    ['nobody else is on a list', [install('slack'), install('google-chat', 'U1')], false],
    ['somebody is on the Slack list', [install('slack', 'U2')], true],
    ['somebody is on the Google Chat list', [install('google-chat', 'U1', 'U2')], true],
    // PAN-7892: these messages do not wait yet, so the list must not say that they do.
    ['somebody is only on the Linear list', [install('linear', 'U2')], false],
    ['the lists are not known yet', null, false],
  ])('%s', (_case, rows, expected) => {
    installs.rows = rows;
    expect(othersCanWrite()).toBe(expected);
  });
});
