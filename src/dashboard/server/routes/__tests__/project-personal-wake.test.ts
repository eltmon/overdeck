/**
 * PAN-7684: opening and waking a sleeping Jira project, through the route, the sleep look, the ages, the check and the
 * issue service, all real. Only Jira, the credential and the scan of the details are not.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';

// The path helpers read OVERDECK_HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7684-wake-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const world = vi.hoisted(() => ({ service: null as unknown, asked: [] as string[] }));
vi.mock('../dashboard-auth.js', async (original) => ({ ...await original<object>(), resolveRequestCredential: () => ({ kind: 'root-session' }) }));
vi.mock('../../services/issue-service-singleton.js', () => ({ getSharedIssueService: () => world.service }));
vi.mock('../../services/project-resource-refresh-queue.js', () => ({ enqueueProjectResourceRefresh: vi.fn() }));
vi.mock('../../../../lib/tracker/factory.js', async (original) => ({
  ...await original<object>(),
  createJiraTrackerForProject: (key: string) => ({
    listIssues: () => Effect.sync(() => {
      world.asked.push(key);
      return [{ id: key, ref: `${key.toUpperCase()}-1`, title: 'A ticket', state: 'open', labels: [] }];
    }),
  }),
}));

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { CacheService } = await import('../../services/cache-service.js');
const { IssueDataService } = await import('../../services/issue-data-service.js');
const { _resetOpenProjectsForTests } = await import('../../services/open-projects.js');
const { readProjectFreshness } = await import('../../services/project-freshness.js');
const { resetProjectSleepForTests } = await import('../../services/project-sleep.js');
const { projectPersonalRouteLayer } = await import('../project-personal.js');

const T = Date.parse('2026-12-28T12:00:00Z');
const SECOND = 1000;
const cache = new CacheService();
type Service = InstanceType<typeof IssueDataService>;
const service = () => world.service as Service;

async function post(path: string, body: unknown): Promise<number> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/registered-projects/personal/${path}`, {
    method: 'POST', headers: { Origin: 'http://localhost:3011', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(projectPersonalRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return response.status;
}
const change = (kind: 'sleep' | 'wake') => post('change', { keys: ['quiet'], change: { kind } });
const open = (seq: number) => post('open', { page: 'tab', seq, projects: ['quiet'], used: [] });
/** What the timer does. */
const poll = () => service().invalidateTracker('jira');
/** When the issues of a project were last read, by its ages, in seconds after `T`. */
const readAt = async (key: string) => {
  const at = (await readProjectFreshness(Date.now(), { fresh: true })).projects.find((project) => project.key === key)!.facts.issues!.at;
  return at === null ? null : (at - T) / SECOND;
};
const wait = (seconds: number) => vi.setSystemTime(Date.now() + seconds * SECOND);

beforeEach(async () => {
  vi.useFakeTimers({ now: T, toFake: ['Date'] });
  writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n${['quiet', 'busy'].map((key) => `  ${key}:\n    name: ${key}\n    path: ${TEST_HOME}/${key}\n    tracker: jira\n    issue_prefix: ${key.toUpperCase()}\n`).join('')}`);
  _resetOpenProjectsForTests();
  cache.invalidate('jira');
  world.service = new IssueDataService(cache);
  await poll();
  await change('sleep');
  world.asked.length = 0;
});
afterEach(async () => {
  await change('wake');
  resetProjectSleepForTests();
  service().stop();
  vi.useRealTimers();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('a sleeping project on Jira beside an awake one', () => {
  it('is checked at once when it opens, however recently the other one was polled', async () => {
    wait(100);
    await poll();
    expect(world.asked).toEqual(['busy']);
    wait(20);
    expect([await readAt('quiet'), await readAt('busy')]).toEqual([0, 100]);

    expect(await open(1)).toBe(200);
    await eventually(() => expect(world.asked).toEqual(['busy', 'quiet', 'busy']), { advanceFakeTimers: false });
    await eventually(async () => expect(await readAt('quiet')).toBe(120), { advanceFakeTimers: false });
    // The page repeats its note.
    await open(2);
    expect(world.asked).toHaveLength(3);
  });

  it('keeps the time of its own last read after it wakes and after a restart, until a poll reads it', async () => {
    wait(100);
    await poll();
    wait(100);
    await poll();
    await change('wake');
    expect([await readAt('quiet'), await readAt('busy')]).toEqual([0, 200]);

    world.service = new IssueDataService(cache);
    (service() as unknown as { loadCachedData(): void }).loadCachedData();
    expect([await readAt('quiet'), await readAt('busy')]).toEqual([0, 200]);
    await poll();
    expect([await readAt('quiet'), await readAt('busy')]).toEqual([200, 200]);
  });
});
