/** PAN-7099: `pan orders start` in a unit test never reads the running dashboard's plan usage. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ startFlywheelRun: vi.fn(), panDir: '' }));

vi.mock('../../../../src/cli/commands/flywheel.js', () => ({ startFlywheelRun: mocks.startFlywheelRun }));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  getProjectSync: () => ({ path: '/fake/other-project' }),
}));
vi.mock('../../../../src/lib/pan-dir/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/pan-dir/paths.js')>()),
  getProjectPanPaths: () => ({ panDir: mocks.panDir }),
}));

import { createOrdersCommand } from '../../../../src/cli/commands/orders.js';
import { createBook } from '../../../../src/lib/orders/writer.js';
import { headroomWarnings } from '../../../../src/lib/plan-usage/headroom.js';

const BOOK = '2026-07-18-running-start';
const at95 = {
  generatedAt: '2026-12-23T12:00:00.000Z',
  refreshMinutes: 5,
  claudePolling: true,
  providers: ['claude', 'codex'].map((id) => ({
    id,
    activeAccountKey: `${id}:native`,
    accounts: [{
      key: `${id}:native`,
      windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: 95, resetsAt: null, modelScope: null }],
    }],
  })),
} as unknown as PlanUsageSnapshot;

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orders-headroom-'));
  mocks.panDir = join(root, '.pan');
  mkdirSync(mocks.panDir);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('prints only the delivery line while the dashboard would report 95% used', async () => {
  // Guards the fixture: this reading does produce a warning when something reads it.
  expect(headroomWarnings(at95, ['claude-opus-5-6'], 80)).toHaveLength(1);
  const fetchStub = vi.fn(async () => new Response(JSON.stringify(at95)));
  vi.stubGlobal('fetch', fetchStub);
  await createBook(mocks.panDir, { id: BOOK, name: 'Running Start', createdAt: '2026-07-18T12:00:00.000Z' });
  mocks.startFlywheelRun.mockResolvedValue({ runId: 'conv-flywheel', delivered: 'running-conversation' });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});

  await createOrdersCommand().parseAsync(['start', BOOK, '--project', 'other-project'], { from: 'user' });

  expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
    `Flywheel already running; sent order book ${BOOK} to conversation conv-flywheel`,
  ]);
  expect(fetchStub).not.toHaveBeenCalled();
});
