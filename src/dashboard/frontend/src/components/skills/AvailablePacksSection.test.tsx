/**
 * PAN-6152 WI-4: Available packs match not-added known packs by author or alias.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { AvailablePacksSection } from './AvailablePacksSection';
import type { AvailableGroup, AvailablePack, PackNote } from './availablePacks';

function availablePack(id: string, overrides: Partial<AvailablePack> = {}): AvailablePack {
  return {
    id,
    url: `https://github.com/eltmon/${id}`,
    ref: 'e'.repeat(40),
    adapter: 'plain',
    disclosure: null,
    displayName: null,
    author: null,
    aliases: [],
    summary: null,
    added: false,
    dashboardAddable: true,
    reason: null,
    addCommand: `pan skills pack add ${id}`,
    groups: [],
    ...overrides,
  };
}

const PSTACK = availablePack('pstack', {
  displayName: 'pstack', author: 'poteto', aliases: ['poteto', 'pstack'], summary: "poteto's pstack workflow skills.",
});
const HYPERFRAMES = availablePack('hyperframes', { author: 'HeyGen', aliases: ['heygen'], groups: ['video'] });
const VIDEO: AvailableGroup = {
  name: 'video', packs: ['hyperframes'], source: 'built-in', missing: ['hyperframes'], unknown: [], dashboardAddable: true,
  addCommand: 'pan skills pack add --group video',
};

let listing: { packs: AvailablePack[]; groups: AvailableGroup[]; notes?: PackNote[] };

beforeEach(() => {
  listing = { packs: [PSTACK, HYPERFRAMES, availablePack('remotion')], groups: [VIDEO] };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => listing })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection(search: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AvailablePacksSection search={search} />
    </QueryClientProvider>,
  );
}

const shownPacks = () => [...document.querySelectorAll('[data-available-pack]')].map(row => row.getAttribute('data-available-pack'));

describe('AvailablePacksSection pack metadata (PAN-6152)', () => {
  it('finds a not-added pack by its author and shows the author and summary', async () => {
    renderSection('poteto');
    await waitFor(() => expect(document.querySelector('[data-available-pack="pstack"]')).toBeTruthy());
    expect(shownPacks()).toEqual(['pstack']);
    const row = document.querySelector('[data-available-pack="pstack"]') as HTMLElement;
    expect(row.textContent).toContain('by poteto');
    expect(row.querySelector('[data-testid="available-pack-summary"]')?.textContent).toBe("poteto's pstack workflow skills.");
  });

  it('matches case-insensitively and lists the group whose missing member matches', async () => {
    renderSection('  HeyGen ');
    await waitFor(() => expect(document.querySelector('[data-available-pack="hyperframes"]')).toBeTruthy());
    expect(shownPacks()).toEqual(['hyperframes']);
    expect(document.querySelector('[data-available-group="video"]')).toBeTruthy();
  });

  it('renders nothing for a search nothing matches', async () => {
    renderSection('zzz');
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelector('[data-testid="available-packs"]')).toBeNull();
  });

  it('skips a pack that is already added', async () => {
    listing = { packs: [{ ...PSTACK, added: true }], groups: [] };
    renderSection('poteto');
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelector('[data-testid="available-packs"]')).toBeNull();
  });
});

describe('AvailablePacksSection notes (PAN-7837)', () => {
  const TAILWIND: PackNote = { names: ['tailwind', 'tailwindcss'], text: 'No Tailwind pack yet.' };

  it('shows the note of a tool without a pack when the search names it', async () => {
    listing = { packs: [PSTACK], groups: [], notes: [TAILWIND] };
    renderSection('TailwindCSS');
    await waitFor(() => expect(document.querySelector('[data-testid="available-pack-note"]')?.textContent).toBe('No Tailwind pack yet.'));
    expect(shownPacks()).toEqual([]);
  });

  it('shows no note without a search or for another search', async () => {
    listing = { packs: [PSTACK], groups: [], notes: [TAILWIND] };
    renderSection('');
    await waitFor(() => expect(shownPacks()).toEqual(['pstack']));
    expect(document.querySelector('[data-testid="available-pack-note"]')).toBeNull();
  });
});

describe('AvailablePacksSection custom packs (PAN-6211)', () => {
  const IMPECCABLE = availablePack('impeccable', {
    url: 'https://github.com/pbakaus/impeccable',
    ref: 'skill-v4.7.0',
    adapter: null,
    known: false,
    commit: 'c'.repeat(40),
    added: true,
    dashboardAddable: false,
    reason: 'needs-ref',
    addCommand: 'pan skills pack add impeccable https://github.com/pbakaus/impeccable --ref skill-v4.7.0',
  });

  it('renders nothing for a listing whose only pack is an added custom pack', async () => {
    listing = { packs: [IMPECCABLE], groups: [] };
    const { container } = renderSection('');
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelector('[data-testid="available-packs"]')).toBeNull();
    expect(container.textContent ?? '').not.toContain('impeccable');
  });

  it('renders only the not-added known pack next to an added custom pack', async () => {
    listing = { packs: [IMPECCABLE, availablePack('remotion', { known: true, commit: null })], groups: [] };
    renderSection('');
    await waitFor(() => expect(document.querySelector('[data-available-pack="remotion"]')).toBeTruthy());
    expect(shownPacks()).toEqual(['remotion']);
    expect(document.querySelector('[data-available-pack="impeccable"]')).toBeNull();
  });
});
