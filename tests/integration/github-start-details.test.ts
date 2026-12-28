/**
 * PAN-7681: a start asks only about the projects that need it. `acme/r3` has CI, the App and no pull request, and GitHub's
 * events arrive, so nothing is under way in it. `acme/r1` has open pull requests of the pipeline, so it is always gathered.
 *
 * The world is that of `github-start-budget.test.ts`. The first life learns everything. In each of the next ones something
 * else of `r3` changed while Overdeck was down.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ProjectScan } from '../../src/dashboard/server/services/resource-first-list.js';
import { closeWorld, openWorld, runLife, type StartWorld } from './github-start-world.js';

const QUIET = 'acme/r3';

interface SeenLife { scans: Record<string, ProjectScan>; ciReads: string[] }

let world: StartWorld;
let onlyMainMoved: SeenLife;
let ticketChanged: SeenLife;
let opened: SeenLife;

/** One start in which GitHub's events arrive, and what came of it. */
async function live(openPages: () => Promise<unknown> = async () => undefined, limits?: { places: number }): Promise<SeenLife> {
  let scans: SeenLife['scans'] = {};
  const { received } = await runLife(world, async () => {
    const { setWebhookHealthProvider } = await import('../../src/lib/overdeck/pr-freshness.js');
    const { getResourceScan } = await import('../../src/dashboard/server/services/resource-discovery.js');
    const putBack = setWebhookHealthProvider(() => true);
    await openPages();
    return () => {
      scans = getResourceScan().projects;
      putBack();
    };
  }, limits);
  return { scans, ciReads: received.map(({ what }) => what).filter((what) => what.includes(`repos/${QUIET}/actions/runs?branch=`)) };
}

const pushToMain = (sha: string) => { Object.assign(world.github.repositories.get(QUIET)!, { head: { sha, rollup: 'SUCCESS' } }); };

beforeAll(async () => {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-start-details-')));
  // So it has places for all; `github-start-new-user.test.ts` is about a first start without them.
  await live(undefined, { places: 1_000 });
  pushToMain('main-2');
  onlyMainMoved = await live();
  Object.assign(world.issues.get(QUIET)![0]!, { labels: ['in-progress', 'bug'], updatedAt: new Date().toISOString() });
  ticketChanged = await live();
  pushToMain('main-3');
  opened = await live(async () => {
    const { noteOpenProjects } = await import('../../src/dashboard/server/services/open-projects.js');
    noteOpenProjects({ page: 'tab', seq: 1, projects: ['r3'] }, Date.now());
  });
}, 120_000);

afterAll(() => closeWorld(world));

describe('a start with a project in which nothing is under way', () => {
  it('does not gather it when only its main branch moved, and does not ask for the CI runs', () => {
    expect(onlyMainMoved.scans['r3']).toEqual({ state: 'waiting', scannedAt: null, deferred: true });
    expect(onlyMainMoved.ciReads).toEqual([]);
  });

  it('gathers it when a ticket changed', () => {
    expect(ticketChanged.scans['r3']).toMatchObject({ state: 'ready' });
  });

  it('gathers it and asks for the CI runs when a page opens it', () => {
    expect(opened.scans['r3']).toMatchObject({ state: 'ready' });
    expect(opened.ciReads.length).toBeGreaterThan(0);
  });

  it('gathers a project with open pull requests each time', () => {
    expect([onlyMainMoved, ticketChanged, opened].map(({ scans }) => scans['r1']?.state)).toEqual(['ready', 'ready', 'ready']);
  });
});
