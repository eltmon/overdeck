import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { unpack, type PackedTimelapseData } from '../core/packed.js';
import { validateTimelapseData } from '../core/schema.js';
import { buildTimelapseData, serializeTimelapse, writeTimelapseFile } from '../node/build-data.js';
import { parseCaptions } from '../node/captions.js';
import { TempRepo } from './helpers/temp-repo.js';

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.remove();
});

const CAPTIONS = '# test milestones\n1700000100|Second — with a dash\n1700000060|First\n';

function fixtureRepo(): TempRepo {
  const repo = new TempRepo();
  repos.push(repo);
  repo.write('README.md', 'hello');
  repo.write('src/a.ts', 'a');
  repo.commit('one', { author: 'Test Person' });
  repo.write('src/a.ts', 'a2');
  repo.write('node_modules/x.js', 'x');
  repo.commit('two');
  // The captions file lives outside the history the test reads (it is written after the last commit).
  repo.write('captions.txt', CAPTIONS);
  return repo;
}

describe('buildTimelapseData', () => {
  it('serializes byte-identically across runs at the same ref, with the full sha in meta.ref', async () => {
    const repo = fixtureRepo();
    const head = repo.git('rev-parse', 'HEAD').trim();
    const options = { repo: repo.dir, ref: 'HEAD', milestonesFile: join(repo.dir, 'captions.txt'), title: 'Fixture' };
    const first = serializeTimelapse(await buildTimelapseData(options));
    const second = serializeTimelapse(await buildTimelapseData(options));
    expect(second).toBe(first);
    expect(first.endsWith('}\n')).toBe(true);
    const packed = JSON.parse(first) as PackedTimelapseData;
    expect(packed.meta).toEqual({ title: 'Fixture', ref: head, refDate: repo.now, source: 'git' });
    expect(head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('writes packed output that unpacks to valid data with the captions milestones', async () => {
    const repo = fixtureRepo();
    const out = join(repo.dir, 'out', 'nested', 'timelapse.json');
    await writeTimelapseFile(out, await buildTimelapseData({ repo: repo.dir, milestonesFile: join(repo.dir, 'captions.txt') }));
    const packed = JSON.parse(readFileSync(out, 'utf8')) as PackedTimelapseData;
    expect(packed.format).toBe('overdeck-timelapse-packed');
    const result = validateTimelapseData(unpack(packed));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const expected = parseCaptions(CAPTIONS).sort((a, b) => a.t - b.t);
    expect(result.data.milestones).toEqual(expected);
    // DEFAULT_EXCLUDES dropped node_modules.
    expect(result.data.events.map((e) => e.path)).toEqual(['README.md', 'src/a.ts', 'src/a.ts']);
  });

  it('writes the object form when packed is false', async () => {
    const repo = fixtureRepo();
    const text = serializeTimelapse(await buildTimelapseData({ repo: repo.dir }), { packed: false });
    const data = JSON.parse(text) as { schemaVersion: number; events: unknown[] };
    expect(data.schemaVersion).toBe(1);
    expect(data.events).toHaveLength(3);
  });
});
