import { describe, expect, it } from 'vitest';
import {
  EMPTY_IMPACT_INPUTS,
  archMapImpactPath,
  archMapListPath,
  archMapShowPath,
  archMapViewUrl,
  hasImpactInputs,
  parseArchMapViewSearch,
  type ArchMapViewTarget,
} from '@overdeck/contracts';

describe('architecture map route paths', () => {
  it('encodes the project key and map name in the list and show paths', () => {
    expect(archMapListPath('my proj')).toBe('/api/projects/my%20proj/maps');
    expect(archMapShowPath('p', 'a/b')).toBe('/api/projects/p/maps/a%2Fb');
  });

  it('builds the impact query in route order', () => {
    const path = archMapImpactPath('my proj', null, {
      issues: ['PAN-1', 'PAN-2'],
      plans: [],
      ranges: ['main~2..main'],
      repo: null,
      since: '7d',
    });
    const [pathname, search] = path.split('?');
    expect(pathname).toBe('/api/projects/my%20proj/map-impact');
    const params = new URLSearchParams(search);
    expect([...params.entries()]).toEqual([
      ['issue', 'PAN-1'],
      ['issue', 'PAN-2'],
      ['range', 'main~2..main'],
      ['since', '7d'],
    ]);
  });

  it('puts map first and repo before since', () => {
    const path = archMapImpactPath('p', 'pipeline', { ...EMPTY_IMPACT_INPUTS, repo: 'api', since: '24h', plans: ['x.json'] });
    expect([...new URLSearchParams(path.split('?')[1]).keys()]).toEqual(['map', 'plan', 'repo', 'since']);
  });

  it('leaves out the "?" when there is no input', () => {
    expect(archMapImpactPath('p', null, EMPTY_IMPACT_INPUTS)).toBe('/api/projects/p/map-impact');
  });
});

describe('architecture map view link', () => {
  const target: ArchMapViewTarget = {
    projectKey: 'my proj',
    map: 'architecture',
    inputs: {
      issues: ['PAN-1', 'PAN-2'],
      plans: ['docs/plan file.json'],
      ranges: ['main~3..main'],
      repo: 'api',
      since: '2026-12-01',
    },
  };

  it('round-trips every field through the parser', () => {
    const url = archMapViewUrl('http://x:3011/', target);
    expect(url.startsWith('http://x:3011/architecture-map?project=')).toBe(true);
    expect(parseArchMapViewSearch(new URL(url).searchParams)).toEqual(target);
  });

  it('returns null when the link names no project', () => {
    expect(parseArchMapViewSearch(new URLSearchParams('map=a'))).toBeNull();
  });

  it('drops empty values', () => {
    expect(parseArchMapViewSearch(new URLSearchParams('project=p&issue=&since='))).toEqual({
      projectKey: 'p',
      map: null,
      inputs: EMPTY_IMPACT_INPUTS,
    });
  });
});

describe('hasImpactInputs', () => {
  it('is false for no inputs and for repo alone', () => {
    expect(hasImpactInputs(EMPTY_IMPACT_INPUTS)).toBe(false);
    expect(hasImpactInputs({ ...EMPTY_IMPACT_INPUTS, repo: 'api' })).toBe(false);
  });

  it('is true when since is set', () => {
    expect(hasImpactInputs({ ...EMPTY_IMPACT_INPUTS, since: '24h' })).toBe(true);
  });
});
