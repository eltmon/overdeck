/** PAN-7837 WI-5: the skills that come with a project's npm packages, and their confirmation. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { PackageSkillsSection } from './PackageSkillsSection';
import type { PackPreviewDto, ProjectPackage, ProjectPackages } from './availablePacks';

const HASH = '7'.repeat(40);
const pkg = (name: string, packId: string, state: ProjectPackage['state']): ProjectPackage => ({
  name, version: '1.2.3', license: 'MIT', skills: [`${name.replace(/^@.*\//, '')}-use`], packId, added: state !== 'new', state,
});
const PREVIEW: PackPreviewDto = {
  id: 'tanstack', url: 'npm:@tanstack/*', ref: 'installed', commit: HASH, adapter: 'npm-packages', pluginRoot: null, author: null,
  license: 'MIT', harnesses: ['Claude Code'], skills: [{ name: 'react-router-use', description: 'Use', optIn: false }], excluded: [],
  notApplied: [], executables: [], mcpServers: [], disclosure: null,
  packages: { project: 'demo', loaded: [], broughtAlong: [], withoutSkills: [], refused: [] },
};

let listing: ProjectPackages;
let listStatus: number;
let calls: Array<{ url: string; body?: unknown }>;

beforeEach(() => {
  calls = [];
  listStatus = 200;
  listing = {
    packages: [pkg('@tanstack/react-router', 'tanstack', 'changed'), pkg('some-kit', 'npm-some-kit', 'confirmed'), pkg('other-kit', 'npm:other-kit', 'new')],
    broughtAlong: [{ name: '@tanstack/router-core', version: '1.0.0', license: 'MIT' }],
    refused: [{ name: 'linked-kit', reason: 'it is a linked local package' }],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
    if (url.startsWith('/api/skills/packages')) {
      return { ok: listStatus < 300, status: listStatus, json: async () => (listStatus < 300 ? listing : { error: 'unknown project: demo' }) };
    }
    if (url === '/api/skills/packs') {
      listing = { ...listing, packages: listing.packages.map(row => (row.packId === 'tanstack' ? { ...row, state: 'confirmed' } : row)) };
      return { ok: true, status: 201, json: async () => ({ added: true, preview: PREVIEW }) };
    }
    return { ok: true, status: 200, json: async () => ({ preview: PREVIEW }) };
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PackageSkillsSection projectKey="demo" /></QueryClientProvider>);
}
const openSection = () => fireEvent.click(screen.getByRole('button', { name: 'Skills from npm packages' }));
const row = async (name: string) => {
  await screen.findByText(name);
  return document.querySelector<HTMLElement>(`[data-package="${name}"]`)!;
};

describe('PackageSkillsSection', () => {
  it('reads the packages only once it is open, and shows one row per package', async () => {
    renderSection();
    expect(calls).toEqual([]);
    openSection();
    expect(within(await row('other-kit')).getByRole('button', { name: 'Review and add other-kit' })).toBeTruthy();
    expect(within(await row('some-kit')).getByText('Added')).toBeTruthy();
    expect(within(await row('some-kit')).queryByRole('button')).toBeNull();
    expect((await row('@tanstack/react-router')).textContent).toContain('1.2.3 · MIT');
    expect(calls).toEqual([{ url: '/api/skills/packages?project=demo' }]);
    expect(screen.getByText('@tanstack/router-core')).toBeTruthy();
    expect(screen.getByTestId('package-skills').textContent).toContain('linked-kit was not read: it is a linked local package');
  });

  it('opens the preview of changed text, and a confirmation makes it Added again', async () => {
    renderSection();
    openSection();
    const changed = await row('@tanstack/react-router');
    expect(within(changed).getByText('Changed since you confirmed it')).toBeTruthy();
    fireEvent.click(within(changed).getByRole('button', { name: 'Review @tanstack/react-router' }));

    const trust = await screen.findByRole('button', { name: 'Trust and add 1 pack' });
    expect(calls.at(-1)).toEqual({ url: '/api/skills/packs/preview', body: { id: 'tanstack', project: 'demo' } });
    fireEvent.click(trust);
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/skills/packs', body: { id: 'tanstack', commit: HASH, project: 'demo' } }));
    await waitFor(async () => expect(within(await row('@tanstack/react-router')).getByText('Added')).toBeTruthy());
  });

  it('says so when no package has skills', async () => {
    listing = { packages: [], broughtAlong: [], refused: [] };
    renderSection();
    openSection();
    await screen.findByText('No installed package this project names comes with skills.');
  });

  it('shows a failed read with a retry', async () => {
    listStatus = 404;
    renderSection();
    openSection();
    expect((await screen.findByRole('alert')).textContent).toContain('unknown project: demo');
    listStatus = 200;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await row('some-kit');
  });
});
