import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BrowserAutomationOpenInput } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { decode } from '../../../dashboard/server/routes/browser-agent.js';
import { desktopPages, fakeDesktop } from '../desktop/__tests__/desktop-fakes.js';
import { hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6050 WI-26: agents and the CLI choose the render mode.

afterEach(async () => {
  await stopServerBrowser();
});

describe('render from agents and the CLI (D-2 rule 5)', () => {
  it('opens a streamed tab for render server while the desktop is attached (ac1)', async () => {
    // CP-14.6 passed (PAN-8474): an agent's plain tab is native without a setting, and render server streams.
    const h = hostHarness({ deps: { desktopChannel: fakeDesktop().channel, connectDesktopPage: desktopPages().connect as never } });
    const host = await h.host();
    const native = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, opener: 'agent' }));
    const streamed = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, opener: 'agent', render: 'server' }));
    await settle();
    expect(native.render).toBe('desktop');
    expect(streamed.render).toBe('server');
  });

  it('streams agent-opened tabs while agentTabsNative is off, and person-opened ones stay native (WI-28 ac3)', async () => {
    const h = hostHarness({ deps: { desktopChannel: fakeDesktop().channel, connectDesktopPage: desktopPages().connect as never, agentTabsNative: false } });
    const host = await h.host();
    const agent = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, opener: 'agent' }));
    const person = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, opener: 'person' }));
    await settle();
    expect(agent.render).toBe('server');
    expect(person.render).toBe('desktop');
  });

  it('answers bad_request for any render but server (ac2)', () => {
    expect(decode(BrowserAutomationOpenInput, { render: 'server' })).toMatchObject({ render: 'server' });
    expect(() => decode(BrowserAutomationOpenInput, { render: 'native' })).toThrow(expect.objectContaining({ code: 'bad_request' }));
  });

  it('documents pan browser open --render server (ac4)', () => {
    const doc = readFileSync(join(process.cwd(), 'cli/core-commands.mdx'), 'utf8');
    expect(doc).toContain('--render server');
  });
});
