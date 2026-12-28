import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LivenessVerdict } from '../../liveness.js';
import { CHROME_HELPER_ARGS, chromeHelperMarker, isChromeHelper } from '../chrome-marker.js';
import { chromeHelperRefusal, oneChromeStartAtATime, USE_OVERDECK_BROWSER, type ChromeHelperDeps } from '../chrome.js';
import { workerDir, workerFactsPath } from '../ids.js';

const OTHER = 'agent-pan-7-worker-2';
const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const MINUTE = 60_000;
const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };
const DEAD: LivenessVerdict = { alive: false, reason: 'no-session' };

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'chrome-helper-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function deps(extra: Partial<ChromeHelperDeps> = {}): ChromeHelperDeps {
  return {
    resolveModel: async (input) => input.model ?? 'model-of-the-role',
    signIn: async () => ({ provider: 'anthropic', authMode: 'subscription' }),
    isolationActive: () => false,
    isAlive: async () => ALIVE,
    idleAgeMs: () => 0,
    stop: vi.fn(async () => {}),
    now: () => NOW,
    ...extra,
  };
}

/** Another helper whose marker is `ageMs` old. */
function otherHelper(ageMs = MINUTE): void {
  mkdirSync(workerDir(OTHER), { recursive: true });
  writeFileSync(chromeHelperMarker(OTHER), '');
  utimesSync(chromeHelperMarker(OTHER), (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
}

const ask = (d: ChromeHelperDeps, extra: { harness?: 'codex' | 'claude-code'; model?: string } = {}) => chromeHelperRefusal({ issueId: 'PAN-9', ...extra }, d);

describe('the marker', () => {
  it('marks only a worker that has the file', () => {
    expect(isChromeHelper(OTHER)).toBe(false);
    otherHelper();
    expect(isChromeHelper(OTHER)).toBe(true);
    expect(isChromeHelper('agent-pan-7')).toBe(false);
    expect(isChromeHelper('../agent-pan-7-worker-2')).toBe(false);
    expect(isChromeHelper(undefined)).toBe(false);
  });

  it('denies the five Chrome tools in one argument, which cannot swallow the prompt', () => {
    expect(CHROME_HELPER_ARGS.split(' ')).toEqual(['--chrome', '--disallowedTools=' + [
      'browser_batch', 'javascript_tool', 'read_network_requests', 'read_console_messages', 'gif_creator',
    ].map((tool) => `mcp__claude-in-chrome__${tool}`).join(',')]);
  });
});

describe('chromeHelperRefusal', () => {
  it('answers the resolved model when nothing stands against it', async () => {
    expect(await ask(deps())).toEqual({ model: 'model-of-the-role' });
    expect(await ask(deps(), { harness: 'claude-code', model: 'opus' })).toEqual({ model: 'opus' });
  });

  it.each([
    ['another harness', {}, { harness: 'codex' as const }, 'not on codex'],
    ['isolation', { isolationActive: () => true }, {}, 'isolation is on'],
    ['a model that Claude Code cannot run', { resolveModel: async () => { throw new Error('it needs --model.'); } }, {}, 'it needs --model.'],
    ['a model of another provider', { signIn: async () => ({ provider: 'openai', authMode: 'subscription' }) }, { model: 'gpt-x' }, 'gpt-x is not an Anthropic model. To choose another, set model.'],
    ['an API key', { signIn: async () => ({ provider: 'anthropic', authMode: 'api-key' }) }, {}, 'model-of-the-role has no subscription sign-in here'],
    ['no sign-in', { signIn: async () => ({ provider: 'anthropic', authMode: undefined }) }, {}, 'no subscription sign-in'],
  ])("refuses %s and names Overdeck's browser", async (_label, extra, input, reason) => {
    const answer = await ask(deps(extra), input) as { refusal: string };
    expect(answer.refusal).toContain(reason);
    expect(answer.refusal.endsWith(USE_OVERDECK_BROWSER)).toBe(true);
  });

  it('names the helper at work, and stops nothing', async () => {
    otherHelper();
    const d = deps({ idleAgeMs: () => 10 * MINUTE });
    const { refusal } = await ask(d) as { refusal: string };
    expect(refusal).toContain(OTHER);
    expect(refusal).toContain('Wait for its report');
    expect(refusal).not.toContain(USE_OVERDECK_BROWSER);
    expect(d.stop).not.toHaveBeenCalled();
  });

  it('stops a helper that is idle for more than 10 minutes, then lets the new one start', async () => {
    otherHelper(60 * MINUTE);
    for (const idleAgeMs of [() => 10 * MINUTE + 1, () => null]) {
      const d = deps({ idleAgeMs });
      expect(await ask(d)).toEqual({ model: 'model-of-the-role' });
      expect(d.stop).toHaveBeenCalledWith(OTHER);
    }
  });

  it('ignores an ended helper, but not one whose launch still runs', async () => {
    const d = deps({ isAlive: async () => DEAD });
    otherHelper(2 * MINUTE);
    expect(await ask(d)).toEqual({ model: 'model-of-the-role' });
    otherHelper(1000);
    expect(await ask(d)).toHaveProperty('refusal');
    writeFileSync(workerFactsPath(OTHER), '{}');
    expect(await ask(d)).toEqual({ model: 'model-of-the-role' });
    expect(d.stop).not.toHaveBeenCalled();
  });

  it('ignores a live worker without the marker', async () => {
    mkdirSync(workerDir(OTHER), { recursive: true });
    expect(existsSync(chromeHelperMarker(OTHER))).toBe(false);
    expect(await ask(deps())).toEqual({ model: 'model-of-the-role' });
  });
});

it('runs two starts in turn, also after one fails', async () => {
  const order: string[] = [];
  const first = oneChromeStartAtATime(async () => { order.push('a'); await Promise.resolve(); order.push('a end'); throw new Error('no'); });
  const second = oneChromeStartAtATime(async () => { order.push('b'); return 2; });
  await expect(first).rejects.toThrow('no');
  expect(await second).toBe(2);
  expect(order).toEqual(['a', 'a end', 'b']);
});
