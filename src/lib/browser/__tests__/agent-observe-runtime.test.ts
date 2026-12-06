import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserTabSnapshot } from '@overdeck/contracts';

import type { TargetTab } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import { ENVIRONMENT_ENDERS, OBSERVATION_ENDERS, endAgentEnvironment, endAgentObservations } from '../agent-observe-end.js';
import {
  captureFilePath,
  checkHeaderNames,
  denyForeignData,
  resolveAgentWritePath,
  withHelperPage,
} from '../agent-observe-runtime.js';
import type { ServerTab } from '../host-types.js';

// PAN-6043 WI-2: the profile data rule (D-3), write paths (D-16), the header deny-list (D-8),
// helper pages and the claim-end enders (D-17).

let root: string;
let workspace: string;
const operator: BrowserCaller = { kind: 'operator', label: 'Operator' };
const agentCaller = (): BrowserCaller => ({
  kind: 'agent',
  agentId: 'agent-pan-1',
  agentKind: 'agent',
  label: 'PAN-1 · work',
  scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
  projectKey: 'overdeck',
  uploadRoots: [workspace],
});

const target = (foreignProfile: boolean): TargetTab => ({
  snapshot: { tabId: 'tab-1', profileId: foreignProfile ? 'default' : 'agents' } as BrowserTabSnapshot,
  viewers: 1,
  foreignProfile,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'pan-6043-observe-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace);
});

afterEach(async () => {
  ENVIRONMENT_ENDERS.length = 0;
  OBSERVATION_ENDERS.length = 0;
  await rm(root, { recursive: true, force: true });
});

describe('denyForeignData (D-3)', () => {
  it('refuses an agent on a foreign-profile tab and allows the operator and the agents profile', () => {
    expect(() => denyForeignData(agentCaller(), target(true))).toThrow(expect.objectContaining({ code: 'browser_profile_data_denied' }));
    expect(() => denyForeignData(agentCaller(), target(true))).toThrow(/This tab uses default/);
    expect(() => denyForeignData(operator, target(true))).not.toThrow();
    expect(() => denyForeignData(agentCaller(), target(false))).not.toThrow();
  });
});

describe('resolveAgentWritePath (D-16)', () => {
  it('accepts a new file inside the workspace', async () => {
    await expect(resolveAgentWritePath({}, agentCaller(), path.join(workspace, 'out.bin'))).resolves.toBe(path.join(workspace, 'out.bin'));
  });

  it('refuses a path outside the roots, a relative path and a symlinked folder that escapes', async () => {
    await expect(resolveAgentWritePath({}, agentCaller(), '/etc/x')).rejects.toMatchObject({ code: 'browser_write_path_denied' });
    await expect(resolveAgentWritePath({}, agentCaller(), 'out.bin')).rejects.toMatchObject({ code: 'browser_write_path_denied' });
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(workspace, 'escape'));
    await expect(resolveAgentWritePath({}, agentCaller(), path.join(workspace, 'escape', 'x.bin'))).rejects.toMatchObject({
      code: 'browser_write_path_denied',
    });
  });

  it('refuses an existing file, also for the operator, who may otherwise write anywhere', async () => {
    const existing = path.join(workspace, 'exists.bin');
    await writeFile(existing, 'x');
    await expect(resolveAgentWritePath({}, agentCaller(), existing)).rejects.toMatchObject({ code: 'bad_request', message: `${existing} exists.` });
    await expect(resolveAgentWritePath({}, operator, existing)).rejects.toMatchObject({ code: 'bad_request' });
    const elsewhere = path.join(root, 'operator.bin');
    await expect(resolveAgentWritePath({}, operator, elsewhere)).resolves.toBe(elsewhere);
  });
});

describe('captureFilePath', () => {
  it('builds <home>/tmp/browser-captures/<agent>/<tabId>-<now>.<ext> in a 0700 folder', async () => {
    const rt = { overdeckHome: () => root, now: () => 1234 };
    const file = await captureFilePath(rt, agentCaller(), 'tab/1', 'pdf');
    expect(file).toBe(path.join(root, 'tmp', 'browser-captures', 'agent-pan-1', 'tab_1-1234.pdf'));
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(await captureFilePath(rt, operator, 'tab-1', 'har')).toBe(path.join(root, 'tmp', 'browser-captures', 'operator', 'tab-1-1234.har'));
  });
});

describe('checkHeaderNames (D-8)', () => {
  it('refuses denied names in any case and accepts others', () => {
    for (const name of ['Host', 'cookie', 'Proxy-Authorization', 'sec-fetch-site', ':authority', 'Transfer-Encoding']) {
      expect(() => checkHeaderNames([name])).toThrow(expect.objectContaining({ code: 'bad_request', message: `Overdeck does not let agents set the ${name} header.` }));
    }
    expect(() => checkHeaderNames(['X-Test', 'Authorization', 'Accept-Language'])).not.toThrow();
  });
});

describe('withHelperPage', () => {
  it('opens a page in the tab context and closes it after the work, also when the work fails', async () => {
    const helper = { close: vi.fn(async () => undefined) };
    const tab = { page: { context: () => ({ newPage: vi.fn(async () => helper) }) } } as unknown as ServerTab;
    await expect(withHelperPage(tab, async (page) => page === (helper as never))).resolves.toBe(true);
    await expect(withHelperPage(tab, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(helper.close).toHaveBeenCalledTimes(2);
  });
});

describe('enders (D-17)', () => {
  it('endAgentEnvironment runs only environment enders; endAgentObservations runs both and ignores failures', async () => {
    const tab = {} as ServerTab;
    const environment = vi.fn(async () => undefined);
    const observation = vi.fn(async () => undefined);
    ENVIRONMENT_ENDERS.push(async () => Promise.reject(new Error('closed')), environment);
    OBSERVATION_ENDERS.push(observation);
    await endAgentEnvironment(tab);
    expect(environment).toHaveBeenCalledTimes(1);
    expect(observation).not.toHaveBeenCalled();
    await endAgentObservations(tab);
    expect(environment).toHaveBeenCalledTimes(2);
    expect(observation).toHaveBeenCalledWith(tab);
  });
});
