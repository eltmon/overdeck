import { describe, expect, it } from 'vitest';
import type { AvailablePack, AvailablePackListing } from '../../skill-packs/known.js';
import { packMetadata } from '../../skill-packs/pack-metadata.js';
import type { PackCatalogEntry } from '../catalog.js';
import { searchAvailablePacks } from '../pack-search.js';

function listed(id: string, added: boolean, groups: string[] = []): AvailablePack {
  return {
    id,
    url: `https://github.com/eltmon/${id}`,
    ref: 'e'.repeat(40),
    adapter: 'plain',
    disclosure: null,
    ...packMetadata(id),
    known: true,
    commit: added ? 'a'.repeat(40) : null,
    added,
    dashboardAddable: true,
    reason: null,
    addCommand: `pan skills pack add ${id}`,
    groups,
  };
}

const LISTING: AvailablePackListing = {
  packs: [listed('hyperframes', false, ['video']), listed('pstack', true), listed('remotion', true, ['video'])],
  groups: [
    {
      name: 'video',
      packs: ['remotion', 'hyperframes'],
      source: 'built-in',
      missing: ['hyperframes'],
      unknown: [],
      dashboardAddable: true,
      addCommand: 'pan skills pack add --group video',
    },
  ],
  notes: [
    { names: ['tailwind', 'tailwindcss'], text: 'No Tailwind pack yet.' },
    { names: ['radix', 'radix-ui'], text: 'No Radix pack yet.' },
  ],
};

const CAPABILITIES = {
  hooks: false,
  mcpServers: false,
  commands: false,
  agents: false,
  contextInjection: false,
  gitHooks: false,
  executables: [],
  projectMutatingSkills: [],
  requiresCli: [],
};

const CATALOG: PackCatalogEntry[] = [
  {
    id: 'pstack',
    url: 'https://github.com/eltmon/plugins',
    ref: 'main',
    commit: 'a'.repeat(40),
    adapter: 'claude-plugin',
    cached: true,
    manifest: {
      skills: [
        { name: 'unslop', dir: 'skills/unslop', description: 'Remove filler from prose.', optIn: false },
        { name: 'poteto-mode', dir: 'skills/poteto-mode', description: 'Work in poteto mode.', optIn: false },
        { name: 'reflect', dir: 'skills/reflect', description: 'Reflect on the session.', optIn: true },
      ],
      capabilities: CAPABILITIES,
      license: 'MIT',
      pluginName: 'pstack',
    },
  },
  {
    id: 'remotion',
    url: 'https://github.com/eltmon/remotion-skills',
    ref: 'main',
    commit: 'b'.repeat(40),
    adapter: 'plain',
    cached: false,
    manifest: null,
  },
];

// PAN-6211: a custom pack (outside KNOWN_PACKS) as listAvailablePacks returns it.
const IMPECCABLE: AvailablePack = {
  id: 'impeccable',
  url: 'https://github.com/pbakaus/impeccable',
  ref: 'skill-v4.7.0',
  adapter: null,
  disclosure: null,
  ...packMetadata('impeccable'),
  known: false,
  commit: 'c'.repeat(40),
  added: true,
  dashboardAddable: false,
  reason: 'needs-ref',
  addCommand: 'pan skills pack add impeccable https://github.com/pbakaus/impeccable --ref skill-v4.7.0',
  groups: [],
};

const CUSTOM_LISTING: AvailablePackListing = { packs: [...LISTING.packs, IMPECCABLE], groups: LISTING.groups, notes: LISTING.notes };

const CUSTOM_CATALOG: PackCatalogEntry[] = [
  ...CATALOG,
  {
    id: 'impeccable',
    url: 'https://github.com/pbakaus/impeccable',
    ref: 'skill-v4.7.0',
    commit: 'c'.repeat(40),
    adapter: 'plain',
    cached: true,
    manifest: {
      skills: [
        { name: 'impeccable', dir: 'skills/impeccable', description: 'Polish frontend design.', optIn: false },
        { name: 'audit', dir: 'skills/audit', description: 'Audit typography and spacing.', optIn: false },
      ],
      capabilities: CAPABILITIES,
      license: 'Apache-2.0',
      pluginName: null,
    },
  },
];

const ids = (result: ReturnType<typeof searchAvailablePacks>) => result.packs.map((pack) => pack.id);

describe('searchAvailablePacks (PAN-6152 D-5)', () => {
  it('returns a metadata match with every cached skill id, opt-in included', () => {
    const result = searchAvailablePacks(LISTING, CATALOG, 'poteto');
    expect(ids(result)).toEqual(['pstack']);
    expect(result.packs[0]?.skills).toEqual(['pstack/poteto-mode', 'pstack/reflect', 'pstack/unslop']);
    expect(result.groups).toEqual([]);
  });

  it('returns only the matching skills on a skill-only match', () => {
    const result = searchAvailablePacks(LISTING, CATALOG, 'UNSLOP');
    expect(ids(result)).toEqual(['pstack']);
    expect(result.packs[0]?.skills).toEqual(['pstack/unslop']);
  });

  it('returns a not-added known pack that matches by author with no skills, and its group', () => {
    const result = searchAvailablePacks(LISTING, CATALOG, 'heygen');
    expect(ids(result)).toEqual(['hyperframes']);
    expect(result.packs[0]?.skills).toEqual([]);
    expect(result.groups.map((group) => group.name)).toEqual(['video']);
  });

  it('returns a group whose name matches', () => {
    const result = searchAvailablePacks(LISTING, CATALOG, 'video');
    expect(result.groups.map((group) => group.name)).toEqual(['video']);
  });

  it('returns an added but uncached pack on a metadata match with no skills', () => {
    const result = searchAvailablePacks(LISTING, CATALOG, 'remotion-dev');
    expect(ids(result)).toEqual(['remotion']);
    expect(result.packs[0]?.skills).toEqual([]);
  });

  it('returns nothing for a needle that matches nothing', () => {
    expect(searchAvailablePacks(LISTING, CATALOG, 'zzz')).toEqual({ packs: [], groups: [], notes: [] });
  });
});

describe('searchAvailablePacks notes (PAN-7837)', () => {
  it('returns the note whose names contain the query, and no pack', () => {
    const result = searchAvailablePacks(LISTING, CATALOG, ' TailwindCSS ');
    expect(result).toEqual({ packs: [], groups: [], notes: [LISTING.notes[0]] });
    expect(searchAvailablePacks(LISTING, CATALOG, 'radix-ui').notes).toEqual([LISTING.notes[1]]);
  });

  it('returns no note for a query that finds a pack', () => {
    expect(searchAvailablePacks(LISTING, CATALOG, 'poteto').notes).toEqual([]);
  });
});

describe('searchAvailablePacks with a custom pack (PAN-6211)', () => {
  it('returns a custom pack matched by id with every cached skill id', () => {
    const result = searchAvailablePacks(CUSTOM_LISTING, CUSTOM_CATALOG, 'impeccable');
    expect(ids(result)).toEqual(['impeccable']);
    expect(result.packs[0]).toMatchObject({ known: false, added: true });
    expect(result.packs[0]?.skills).toContain('impeccable/impeccable');
  });

  it('returns a custom pack with only the skill whose description matches', () => {
    const result = searchAvailablePacks(CUSTOM_LISTING, CUSTOM_CATALOG, 'typography');
    expect(ids(result)).toEqual(['impeccable']);
    expect(result.packs[0]?.skills).toEqual(['impeccable/audit']);
  });
});
