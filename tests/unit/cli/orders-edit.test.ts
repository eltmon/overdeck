import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOrdersCommand, runOrdersAdd, runOrdersCreate } from '../../../src/cli/commands/orders.js';
import {
  registerOrdersEditCommands,
  runOrdersAddWarnings,
  runOrdersCandidates,
  runOrdersCheck,
  runOrdersItem,
  runOrdersPause,
  runOrdersPreview,
  runOrdersResume,
  runOrdersRename,
  runOrdersSet,
  runOrdersWorkLines,
} from '../../../src/cli/commands/orders-edit.js';
import * as dashboardCall from '../../../src/cli/commands/dashboard-call.js';
import { DashboardUnreachableError } from '../../../src/cli/commands/dashboard-call.js';
import { createBook } from '../../../src/lib/orders/writer.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';

const { mockGetProjectSync, mockGetProjectPanPaths, mockStartFlywheelRun, mockFindProjectByPath } = vi.hoisted(() => ({
  mockGetProjectSync: vi.fn(),
  mockGetProjectPanPaths: vi.fn(),
  mockStartFlywheelRun: vi.fn(),
  mockFindProjectByPath: vi.fn(),
}));

vi.mock('../../../src/lib/pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/pan-dir/paths.js')>();
  return {
    ...actual,
    getProjectPanPaths: (root: string) => mockGetProjectPanPaths(root) ?? actual.getProjectPanPaths(root),
  };
});

vi.mock('../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/projects.js')>();
  return {
    ...actual,
    getProjectSync: mockGetProjectSync,
    findProjectByPath: mockFindProjectByPath,
  };
});

// Copied into a plain object, so a test can replace `callDashboard` for a whole command.
vi.mock('../../../src/cli/commands/dashboard-call.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/cli/commands/dashboard-call.js')>(),
}));

vi.mock('../../../src/cli/commands/flywheel.js', () => ({
  startFlywheelRun: mockStartFlywheelRun,
}));

const roots: string[] = [];
const at = '2026-07-18T12:00:00.000Z';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function gitFixture(options: { projectFiles?: boolean } = {}): string {
  const root = join(process.cwd(), `.test-orders-edit-cli-${process.pid}-${roots.length}`);
  const origin = `${root}-origin.git`;
  roots.push(root, origin);
  mkdirSync(root, { recursive: true });
  git(['init'], root);
  git(['config', 'user.name', 'Orders Edit CLI Test'], root);
  git(['config', 'user.email', 'orders-edit-cli@example.com'], root);
  writeFileSync(join(root, 'README.md'), 'orders edit cli fixture\n', 'utf8');
  git(['add', 'README.md'], root);
  if (options.projectFiles !== false) {
    mkdirSync(join(root, '.pan', 'notes'), { recursive: true });
    writeFileSync(join(root, '.pan', 'notes', 'fixture.md'), 'fixture\n', 'utf8');
    git(['add', '.pan/notes/fixture.md'], root);
  }
  git(['commit', '-m', 'seed'], root);
  git(['branch', '-M', 'main'], root);
  // A bare clone, not a push: an agent pane's git guard refuses a push to any `main`.
  execFileSync('git', ['clone', '-q', '--bare', root, origin], { encoding: 'utf8' });
  git(['remote', 'add', 'origin', origin], root);
  git(['fetch', '-q', 'origin'], root);
  git(['branch', '-q', '--set-upstream-to=origin/main', 'main'], root);
  return join(root, '.pan');
}

beforeEach(() => {
  mockGetProjectSync.mockReset().mockReturnValue(null);
  mockGetProjectPanPaths.mockReset().mockReturnValue(undefined);
  mockStartFlywheelRun.mockReset();
  mockFindProjectByPath.mockReset().mockReturnValue(null);
});

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('pan orders rename, set, pause, resume (PAN-5598 WI-7)', () => {
  it('rename writes the new name and commits', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Original Name', deps);
    const renamed = await runOrdersRename(created.id, 'New Name', deps);
    expect(renamed.name).toBe('New Name');
    expect(git(['log', '-1', '--format=%s'], dirname(panDir))).toBe(`chore(orders): rename order book ${created.id}`);
  });

  it('PAN-6961: keeps rename local and names the resolved project when the plan home is registered as another project with commit true', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    const book = await createBook(panDir, { id: '2026-07-18-owner', name: 'Owner', createdAt: at });
    mockGetProjectSync.mockImplementation((key: string) =>
      (key === 'app' ? ({ name: 'app', path: '/fake/app', commit_project_artifacts: false } as ProjectConfig) : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir }));
    mockFindProjectByPath.mockReturnValue({ name: 'infra', path: home, commit_project_artifacts: true } as ProjectConfig);
    const beforeHead = git(['rev-parse', 'HEAD'], home);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runOrdersRename(book.id, 'Renamed', { projectKey: 'app', now: () => new Date(at) });

    expect(git(['rev-parse', 'HEAD'], home)).toBe(beforeHead);
    expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('commit_project_artifacts is false for project app'))).toBe(true);
  });

  it('set --parallel 3 writes laneAConcurrency', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Parallel Book', deps);
    const updated = await runOrdersSet(created.id, { parallel: 3 }, deps);
    expect(updated.settings.laneAConcurrency).toBe(3);
  });

  it('set refuses --parallel 9', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Over Limit', deps);
    await expect(runOrdersSet(created.id, { parallel: 9 }, deps)).rejects.toThrow();
  });

  it('set --no-brief clears the overlay', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Brief Book', deps);
    await runOrdersSet(created.id, { brief: 'docs/overlay.md' }, deps);
    const cleared = await runOrdersSet(created.id, { brief: false }, deps);
    expect(cleared.settings.briefOverlay).toBe('');
  });

  it('set with no flag fails', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('No Flag', deps);
    await expect(runOrdersSet(created.id, {}, deps)).rejects.toThrow('--parallel, --brief, --no-brief, --max-usd, --max-minutes, --max-retries or --no-budget is required');
  });

  it('set --max-usd and --max-retries merge into the budget; --no-budget removes it (PAN-6517)', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Budget Book', deps);
    expect((await runOrdersSet(created.id, { maxUsd: 150 }, deps)).settings.budget).toEqual({ max_usd: 150 });
    expect((await runOrdersSet(created.id, { maxRetries: 3 }, deps)).settings.budget).toEqual({ max_usd: 150, max_retries: 3 });
    const removed = await runOrdersSet(created.id, { budget: false }, deps);
    expect('budget' in removed.settings).toBe(false);
    await expect(runOrdersSet(created.id, { budget: false, maxUsd: 5 }, deps)).rejects.toThrow('--no-budget cannot be combined');
  });

  it('pause records posture drain with the reason, time and cli', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Pausable', deps);
    const paused = await runOrdersPause(created.id, { reason: 'x' }, deps);
    expect(paused.settings).toMatchObject({
      posture: 'drain',
      postureReason: 'x',
      postureSetAt: at,
      postureSetBy: 'cli',
    });
  });

  it('resume records posture open with the default reason', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Resumable', deps);
    await runOrdersPause(created.id, {}, deps);
    const resumed = await runOrdersResume(created.id, {}, deps);
    expect(resumed.settings).toMatchObject({ posture: 'open', postureReason: 'Operator reopened pickup.' });
  });
});

describe('pan orders item (PAN-5598 WI-8)', () => {
  it('item --prereqs sets the list and leaves reVerify unchanged', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Item Book', deps);
    await runOrdersAdd(created.id, ['PAN-2'], { reverify: true }, deps);
    const updated = await runOrdersItem(created.id, 'PAN-2', { prereqs: 'pan-1' }, deps);
    const item = updated.items.find((candidate) => candidate.issue === 'PAN-2');
    expect(item).toMatchObject({ prereqs: ['PAN-1'], reVerify: true });
  });

  it('item --no-reverify clears reVerify', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Item Reverify', deps);
    await runOrdersAdd(created.id, ['PAN-2'], { reverify: true }, deps);
    const updated = await runOrdersItem(created.id, 'PAN-2', { reverify: false }, deps);
    const item = updated.items.find((candidate) => candidate.issue === 'PAN-2');
    expect(item).toMatchObject({ reVerify: false });
  });

  it('item --prereqs "" clears the list', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Item Clear', deps);
    await runOrdersAdd(created.id, ['PAN-2'], { prereqs: 'PAN-1' }, deps);
    const updated = await runOrdersItem(created.id, 'PAN-2', { prereqs: '' }, deps);
    const item = updated.items.find((candidate) => candidate.issue === 'PAN-2');
    expect(item).toMatchObject({ prereqs: [] });
  });

  it('item with no flag fails', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Item No Flag', deps);
    await runOrdersAdd(created.id, ['PAN-2'], {}, deps);
    await expect(runOrdersItem(created.id, 'PAN-2', {}, deps))
      .rejects.toThrow('--prereqs, --reverify, --no-reverify, --plan-at-pickup or --no-plan-at-pickup is required');
  });
});

describe('pan orders preview, candidates, check (PAN-5598 WI-9)', () => {
  it('preview prints the brief', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Preview Book', deps);
    const brief = await runOrdersPreview(created.id, deps);
    expect(brief.startsWith(`# Special orders: ${created.name}`)).toBe(true);
  });

  describe('candidates (PAN-7627)', () => {
    async function candidatesCommand(answer: () => Promise<Response>) {
      const callDashboard = vi.spyOn(dashboardCall, 'callDashboard').mockImplementation(answer);
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const orders = new Command();
      registerOrdersEditCommands(orders);
      await orders.parseAsync(['candidates', '--limit', '5', '--project', 'p'], { from: 'user' });
      const text = (spy: typeof out) => spy.mock.calls.map((call) => String(call[0])).join('\n');
      return { path: callDashboard.mock.calls[0]?.[0], out: text(out), err: text(err) };
    }

    it('prints the position, the issue and the reason that the dashboard answers', async () => {
      const result = await candidatesCommand(async () => Response.json({ candidates: [
        { issue: 'PAN-6', rank: 14, position: 1, why: 'first' },
        { issue: 'PAN-8', rank: 23, position: 2, why: 'second' },
      ] }));
      expect(result).toEqual({
        path: '/api/orders/backlog-candidates?limit=5&project=p', out: '1  PAN-6  first\n2  PAN-8  second', err: '',
      });
      expect(process.exitCode).toBeUndefined();
    });

    it('exits 1 and says what to do without a dashboard', async () => {
      const result = await candidatesCommand(async () => { throw new DashboardUnreachableError('refused'); });
      expect(result.out).toBe('');
      expect(result.err).toContain('The dashboard is not reachable. Start it with pan up, then retry.');
      expect(process.exitCode).toBe(1);
    });

    it('exits 1 while the dashboard still loads the issues', async () => {
      const result = await candidatesCommand(async () => Response.json({ candidates: [], loading: true }));
      expect(result.out).toBe('');
      expect(result.err).toContain('Overdeck is still loading the issues. Try again in a few seconds.');
      expect(process.exitCode).toBe(1);
    });

    it('refuses a limit outside 1 to 100', async () => {
      await expect(runOrdersCandidates(101, { projectKey: 'p' })).rejects.toThrow('--limit must be an integer from 1 to 100');
    });
  });

  it('check prints blocks and sets exit code 1', async () => {
    const callDashboard = vi.fn(async () => new Response(
      JSON.stringify({ validation: { blocks: [{ issue: 'PAN-1', message: 'is not open' }], warns: [{ issue: 'PAN-2', message: 'stale' }] } }),
      { status: 200 },
    ));
    const { blocks, warns } = await runOrdersCheck('b', { projectKey: 'p', callDashboard });
    expect(blocks).toEqual([{ issue: 'PAN-1', message: 'is not open' }]);
    expect(warns).toEqual([{ issue: 'PAN-2', message: 'stale' }]);
  });

  it('check sends the project key it resolved', async () => {
    const calls: Array<{ path: string }> = [];
    const callDashboard = vi.fn(async (path: string) => {
      calls.push({ path });
      return new Response(JSON.stringify({ validation: { blocks: [], warns: [] } }), { status: 200 });
    });
    await runOrdersCheck('b', { projectKey: 'p', callDashboard });
    expect(calls).toEqual([{ path: '/api/orders/b?project=p' }]);
  });

  it('check reports an unreachable dashboard', async () => {
    const callDashboard = vi.fn(async () => {
      throw new DashboardUnreachableError('refused');
    });
    await expect(runOrdersCheck('b', { projectKey: 'p', callDashboard }))
      .rejects.toThrow('The dashboard is not reachable. Start it with pan up, then retry.');
  });

  describe('check-deadline (PAN-6935)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('check-deadline.ac1: is still pending at 14999ms and rejects with the timeout text at 15000ms', async () => {
      const callDashboard = vi.fn((_path: string, init: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DashboardUnreachableError('aborted')));
      }));

      const resultPromise = runOrdersCheck('b', { projectKey: 'p', callDashboard });
      let settled = false;
      resultPromise.catch(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(resultPromise).rejects.toThrow('The dashboard did not answer within 15 seconds.');
      expect(settled).toBe(true);
    });

    it('check-deadline.ac2: a 200 response whose body never ends rejects with the same timeout text', async () => {
      const callDashboard = vi.fn((_path: string, init: { signal?: AbortSignal }) => Promise.resolve({
        ok: true,
        json: () => new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('body read aborted')));
        }),
      } as unknown as Response));

      const resultPromise = runOrdersCheck('b', { projectKey: 'p', callDashboard });
      resultPromise.catch(() => {});

      await vi.advanceTimersByTimeAsync(15_000);
      await expect(resultPromise).rejects.toThrow('The dashboard did not answer within 15 seconds.');
    });

    it('check-deadline.ac3: runOrdersAddWarnings returns one line with the timeout text and no "pan up"', async () => {
      const panDir = gitFixture();
      const callDashboard = vi.fn((_path: string, init: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DashboardUnreachableError('aborted')));
      }));

      const linesPromise = runOrdersAddWarnings('b', ['GOTU-1'], { panDir, projectKey: 'p', callDashboard });
      await vi.advanceTimersByTimeAsync(15_000);
      const lines = await linesPromise;

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('The dashboard did not answer within 15 seconds.');
      expect(lines[0]).not.toContain('pan up');
    });

    it('check-deadline.ac4: a normal answer returns the findings and leaves no pending timer', async () => {
      const callDashboard = vi.fn(async () => new Response(
        JSON.stringify({ validation: { blocks: [], warns: [{ issue: 'PAN-2', message: 'stale' }] } }),
        { status: 200 },
      ));

      const { blocks, warns } = await runOrdersCheck('b', { projectKey: 'p', callDashboard });

      expect(blocks).toEqual([]);
      expect(warns).toEqual([{ issue: 'PAN-2', message: 'stale' }]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('check-deadline.ac5: an unreachable dashboard before the deadline still reports the unreachable text', async () => {
      const callDashboard = vi.fn(async () => {
        throw new DashboardUnreachableError('refused');
      });

      await expect(runOrdersCheck('b', { projectKey: 'p', callDashboard }))
        .rejects.toThrow('The dashboard is not reachable. Start it with pan up, then retry.');
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('pan orders show says what is left (PAN-7627)', () => {
  const noAnswer = 'The dashboard did not answer, so what is left to do is not shown.';
  const landed = { work: { sentence: 'All 9 landed. Nothing left to start.' }, validation: { blocks: [], warns: [] } };
  const block = { code: 'issue-abandoned', issue: 'PAN-5', message: 'PAN-5 was closed without its work being done.' };
  const answers = (body: unknown) => vi.fn(async () => Response.json(body));

  it('returns the sentence of the server, then one line per block', async () => {
    const callDashboard = answers(landed);
    expect(await runOrdersWorkLines('b', { projectKey: 'p', callDashboard })).toEqual(['All 9 landed. Nothing left to start.']);
    expect(callDashboard).toHaveBeenCalledWith('/api/orders/b?project=p', expect.objectContaining({ method: 'GET' }));

    expect(await runOrdersWorkLines('b', {
      projectKey: 'p',
      callDashboard: answers({ work: { sentence: '3 of 8 still to do.' }, validation: { blocks: [], warns: [block] } }),
    })).toEqual(['3 of 8 still to do.']);

    expect(await runOrdersWorkLines('b', {
      projectKey: 'p',
      callDashboard: answers({ work: { sentence: '1 of 4 still to do.' }, validation: { blocks: [block], warns: [] } }),
    })).toEqual(['1 of 4 still to do.', 'To fix: PAN-5 PAN-5 was closed without its work being done.']);
  });

  it('says of each waiting issue what it waits for (PAN-8314)', async () => {
    const row = (issue: string, more = {}) => ({ issue, closed: false, parked: false, terminal: false, ...more });
    const lines = await runOrdersWorkLines('b', { projectKey: 'p', callDashboard: answers({
      items: [
        { issue: 'PAN-81', prereqs: [] }, { issue: 'PAN-82', prereqs: ['pan-81'] }, { issue: 'PAN-83', prereqs: ['PAN-81', 'PAN-90'] },
        { issue: 'PAN-84', prereqs: ['PAN-91', 'PAN-86'] }, { issue: 'PAN-85', prereqs: ['PAN-90'] }, { issue: 'PAN-86', prereqs: ['PAN-90'] }, { issue: 'PAN-87' },
      ],
      progress: { items: [row('PAN-81'), row('PAN-82'), row('PAN-83'), row('PAN-84'), row('PAN-85', { closed: true, terminal: true }), row('PAN-86', { merged: true })] },
      prerequisiteTerminal: { 'PAN-81': false, 'PAN-90': false, 'PAN-91': true },
      prerequisiteLandings: { 'PAN-81': { state: 'main-checking' } },
    }) });
    expect(lines).toEqual([
      'PAN-82: not startable yet: PAN-81 is merged and main is being checked.',
      'PAN-83: not startable yet: PAN-81 is merged and main is being checked, and PAN-90 must land first.',
    ]);
  });

  it('returns one line and does not throw without a dashboard', async () => {
    const callDashboard = vi.fn(async () => { throw new DashboardUnreachableError('refused'); });
    expect(await runOrdersWorkLines('b', { projectKey: 'p', callDashboard })).toEqual([noAnswer]);
  });

  it('gives up after 3 seconds when the body stalls', async () => {
    vi.useFakeTimers();
    try {
      const callDashboard = vi.fn(async (_path: string, init: { signal?: AbortSignal }) => ({
        ok: true,
        json: () => new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('body read aborted')));
        }),
      } as unknown as Response));
      let lines: string[] | undefined;
      const pending = runOrdersWorkLines('b', { projectKey: 'p', callDashboard }).then((value) => { lines = value; });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(lines).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(lines).toEqual([noAnswer]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('the command', () => {
    async function show(flags: string[], answer: () => Promise<Response>) {
      const panDir = gitFixture();
      const book = await createBook(panDir, { id: '2026-07-18-shown', name: 'Shown', createdAt: at });
      mockGetProjectSync.mockReturnValue({ name: 'app', path: '/fake/app' } as ProjectConfig);
      mockGetProjectPanPaths.mockReturnValue({ panDir });
      const callDashboard = vi.spyOn(dashboardCall, 'callDashboard').mockImplementation(answer);
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      await createOrdersCommand().parseAsync(['show', book.id, '--project', 'app', ...flags], { from: 'user' });
      expect(out).toHaveBeenCalledOnce();
      expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({ id: book.id, name: 'Shown' });
      return { err: err.mock.calls.map((call) => String(call[0])), callDashboard };
    }

    it('show-same-words.ac2: prints the JSON alone to stdout and the words to stderr', async () => {
      const { err } = await show([], async () => Response.json({ work: { sentence: '1 of 4 still to do.' }, validation: { blocks: [block] } }));
      expect(err).toEqual(['1 of 4 still to do.', 'To fix: PAN-5 PAN-5 was closed without its work being done.']);
    });

    it('prints a wait to stderr, and stdout stays JSON (PAN-8314)', async () => {
      const { err } = await show([], async () => Response.json({
        items: [{ issue: 'PAN-82', prereqs: ['PAN-81'] }], prerequisiteTerminal: { 'PAN-81': false }, prerequisiteLandings: { 'PAN-81': { state: 'main-red' } },
      }));
      expect(err).toEqual(['PAN-82: not startable yet: PAN-81 is merged and main is red.']);
    });

    it('show-same-words.ac3: --json leaves the words out', async () => {
      const { err, callDashboard } = await show(['--json'], async () => Response.json(landed));
      expect(err).toEqual([]);
      expect(callDashboard).not.toHaveBeenCalled();
    });

    it('show-same-words.ac4: still prints the book and succeeds without a dashboard', async () => {
      const { err } = await show([], async () => { throw new DashboardUnreachableError('refused'); });
      expect(err).toEqual([noAnswer]);
      expect(process.exitCode).toBeUndefined();
    });
  });
});

describe('runOrdersAddWarnings (PAN-6923)', () => {
  it('cli-add-warnings.ac1: returns one WARN line for a tracker-not-connected block about an added issue', async () => {
    const panDir = gitFixture();
    const callDashboard = vi.fn(async () => new Response(
      JSON.stringify({
        validation: {
          blocks: [{ code: 'tracker-not-connected', issue: 'GOTU-1', issues: ['GOTU-1'], message: 'No connected tracker knows GOTU-1.' }],
          warns: [],
        },
      }),
      { status: 200 },
    ));

    const lines = await runOrdersAddWarnings('b', ['GOTU-1'], { panDir, projectKey: 'p', callDashboard });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^WARN /);
    expect(lines[0]).toContain('No connected tracker knows GOTU-1.');
  });

  it('cli-add-warnings.ac2: drops a finding about an issue that was not added', async () => {
    const panDir = gitFixture();
    const callDashboard = vi.fn(async () => new Response(
      JSON.stringify({
        validation: {
          blocks: [{ code: 'tracker-not-connected', issue: 'OTHER-1', issues: ['OTHER-1'], message: 'No connected tracker knows OTHER-1.' }],
          warns: [],
        },
      }),
      { status: 200 },
    ));

    const lines = await runOrdersAddWarnings('b', ['GOTU-1'], { panDir, projectKey: 'p', callDashboard });

    expect(lines).toEqual([]);
  });

  it('cli-add-warnings.ac3: an unreachable dashboard returns one line and never throws', async () => {
    const panDir = gitFixture();
    const callDashboard = vi.fn(async () => {
      throw new DashboardUnreachableError('refused');
    });

    const lines = await runOrdersAddWarnings('b', ['GOTU-1'], { panDir, projectKey: 'p', callDashboard });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Could not check the added issues');
    expect(lines[0]).toContain('The dashboard is not reachable');
    expect(lines[0]).toContain('pan orders check b');
  });

  it('recovery-command.ac1: with a projectKey, the recovery line keeps --project and has no double full stop', async () => {
    const panDir = gitFixture();
    const callDashboard = vi.fn(async () => {
      throw new DashboardUnreachableError('refused');
    });

    const lines = await runOrdersAddWarnings('b', ['GOTU-1'], { panDir, projectKey: 'p', callDashboard });

    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('Run pan orders check b --project p later.')).toBe(true);
    expect(lines[0]).not.toContain('..');
  });

  it('recovery-command.ac2: with no projectKey, the recovery line has no --project', async () => {
    const panDir = gitFixture();

    const lines = await runOrdersAddWarnings('b', ['GOTU-1'], { panDir, cwd: panDir });

    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('Run pan orders check b later.')).toBe(true);
  });
});
