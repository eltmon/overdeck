import { describe, expect, it } from 'vitest';

import type { ProjectData } from '../../components/CommandDeck/projectsData';
import { searchProjects } from '../projectSearch';

const project = (name: string, more: Partial<ProjectData> = {}): ProjectData => ({ key: name.toLowerCase(), name, path: `/srv/${name.toLowerCase()}`, features: [], ...more });
const issues = (...ids: string[]) => ids.map((issueId) => ({ issueId })) as ProjectData['features'];

const PROJECTS = [
  project('Overdeck', { key: 'od', path: '/home/u/Projects/overdeck', githubRepo: 'eltmon/Overdeck', issuePrefixes: ['PAN', 'OVR'], features: issues('PAN-7679', 'PAN-12') }),
  project('Knowledge', { githubRepo: 'eltmon/overdeck-knowledge', issuePrefixes: ['KNO'], features: issues('KNO-9') }),
  project('Mind Your Now', { key: 'myn', gitlabRepo: 'group/planner', owner: 'mindyournow', issuePrefixes: ['MIN'], features: issues('MIN-7679') }),
  project('Site 7679', { key: 'site', githubRepo: 'acme/web' }),
];
const NOTHING = { stars: new Set<string>(), lastUsed: {} };
const search = (query: string, personal: Parameters<typeof searchProjects>[2] = NOTHING, projects = PROJECTS) => (
  searchProjects(projects, query, personal).map(({ project: { name }, why }) => (why ? `${name} (${why})` : name))
);

describe('searchProjects', () => {
  it.each([
    'https://github.com/eltmon/overdeck',
    'http://www.github.com/eltmon/overdeck/',
    'github.com/eltmon/overdeck',
    'https://github.com/eltmon/overdeck.git',
    'https://github.com/ELTMON/OverDeck/pull/7703',
    'https://github.com/eltmon/overdeck/issues/7679#issuecomment-1',
    'https://github.com/eltmon/overdeck?tab=readme',
    'https://github.com/eltmon/overdeck/blob/main/src/a.ts#L3',
    'git@github.com:eltmon/overdeck.git',
    'ssh://git@github.com/eltmon/overdeck.git',
    '  https://github.com/eltmon/overdeck\n',
  ])('finds only the project of the link %s', (link) => {
    expect(search(link)).toEqual(['Overdeck (eltmon/Overdeck)']);
  });

  it('gives an owner\'s projects for a link to the owner', () => {
    expect(search('https://github.com/Eltmon')).toEqual(['Knowledge (eltmon/overdeck-knowledge)', 'Overdeck (eltmon/Overdeck)']);
  });

  it.each(['https://github.com/eltmon/over', 'https://github.com/someone/overdeck', 'git@github.com:acme/site.git', 'github.com/group/planner'])('finds nothing for the unknown repository %s', (link) => {
    expect(search(link)).toEqual([]);
  });

  it('finds the project of an issue id by each of its prefixes, also for an issue that is not loaded', () => {
    expect(search('PAN-7679')).toEqual(['Overdeck (PAN-7679)']);
    expect(search('ovr-1')).toEqual(['Overdeck (OVR-1)']);
  });

  it('gives all projects that share the prefix, the starred one first', () => {
    const shared = [project('A', { issuePrefixes: ['PAN'] }), project('B', { issuePrefixes: ['PAN'] })];
    expect(search('pan-1', { stars: new Set(['b']), lastUsed: {} }, shared)).toEqual(['B (PAN-1)', 'A (PAN-1)']);
  });

  it('reads an id with an unknown prefix as text', () => {
    expect(search('web-1', NOTHING, [...PROJECTS, project('web-1')])).toEqual(['web-1']);
    expect(search('ZZZ-1')).toEqual([]);
  });

  it.each(['7679', '#7679'])('gives the projects with a loaded issue %s first, then the text matches', (query) => {
    expect(search(query)).toEqual(['Mind Your Now (MIN-7679)', 'Overdeck (PAN-7679)', 'Site 7679']);
  });

  it('compares the whole number', () => {
    expect(search('2')).toEqual([]);
    expect(search('12')).toEqual(['Overdeck (PAN-12)']);
  });

  it('says what matched when it is not the name', () => {
    expect(search('myn')).toEqual(['Mind Your Now (myn)']);
    expect(search('mindyournow')).toEqual(['Mind Your Now (mindyournow)']);
    expect(search('planner')).toEqual(['Mind Your Now (group/planner)']);
    expect(search('/home/u/projects')).toEqual(['Overdeck (/home/u/Projects/overdeck)']);
    expect(search('acme/web')).toEqual(['Site 7679 (acme/web)']);
  });

  it('needs every word, each anywhere', () => {
    expect(search('now mind')).toEqual(['Mind Your Now']);
    expect(search('now group')).toEqual(['Mind Your Now (group/planner)']);
    expect(search('now acme')).toEqual([]);
  });

  it('ranks an equal name, an equal key, the start, inside the name, the other labels, then the path', () => {
    const projects = [
      project('In a path', { path: '/srv/deck/x' }), project('Owned', { githubRepo: 'deck/x' }), project('The Deck'),
      project('Deckhand'), project('Deck'), project('By key', { key: 'deck' }),
    ].map((p, i) => ({ ...p, key: p.key === 'deck' && p.name === 'Deck' ? `k${i}` : p.key }));
    expect(search('deck', NOTHING, projects)).toEqual(['Deck', 'By key (deck)', 'Deckhand', 'The Deck', 'Owned (deck/x)', 'In a path (/srv/deck/x)']);
  });

  it('breaks a tie by star, then newest use, then name; a better match still comes first', () => {
    const projects = ['App D', 'App C', 'App B', 'App A', 'App'].map((name) => project(name));
    const personal = { stars: new Set(['app d']), lastUsed: { 'app b': 5, 'app c': 9 } };
    expect(search('app', personal, projects)).toEqual(['App', 'App D', 'App C', 'App B', 'App A']);
  });

  it('finds nothing for an empty text', () => {
    expect(search('  ')).toEqual([]);
  });

  it('finds a tag, also with a word of the name, and says which tag it was (PAN-7684)', () => {
    const personal = { ...NOTHING, tags: { od: ['payments', 'core'], myn: ['Payments'], knowledge: ['docs'] } };
    expect(search('payments', personal)).toEqual(['Mind Your Now (Payments)', 'Overdeck (payments)']);
    expect(search('over payments', personal)).toEqual(['Overdeck (payments)']);
    expect(search('payments', NOTHING)).toEqual([]);
  });
});
