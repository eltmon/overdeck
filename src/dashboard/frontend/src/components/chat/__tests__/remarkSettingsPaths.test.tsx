/** PAN-7826 WI-3: a settings path in an answer is a link per step, in both markdown renderers. */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../lib/wsTransport', () => ({ getTransport: () => ({ request: vi.fn(), resolveFilePathExists: vi.fn() }) }));

import { ChatMarkdown } from '../ChatMarkdown';
import { remarkSettingsPaths } from '../remarkSettingsPaths';

const JIRA = [
  ['Settings', '/settings'],
  ['Tracker Keys', '/settings#tracker-keys'],
  ['Connect Jira', '/settings#tracker-keys-connect-jira'],
];

afterEach(cleanup);

describe.each([false, true])('settings paths in ChatMarkdown (PAN-7826, useStreamdown=%s)', (useStreamdown) => {
  beforeAll(async () => {
    if (useStreamdown) await import('streamdown');
  });

  /** The links of the rendered text, as `[text, href]`. */
  async function linksOf(text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) {
    cleanup();
    const { container } = render(<ChatMarkdown text={`${text}\n\n**end of text**`} useStreamdown={useStreamdown} {...props} />);
    // Streamdown marks bold text, so this shows which renderer ran.
    await waitFor(() => expect(container.querySelector('[data-streamdown="strong"]') !== null).toBe(useStreamdown));
    expect(screen.getByText('end of text')).toBeInTheDocument();
    return [...container.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]);
  }

  it('links all four arrows, bold or not', async () => {
    for (const arrow of ['→', '->', '>', '›']) {
      const path = `Settings ${arrow} Tracker Keys ${arrow} Connect Jira`;
      expect(await linksOf(`Open ${path}.`)).toEqual(JIRA);
      expect(await linksOf(`Open **${path}**, then wait.`)).toEqual(JIRA);
    }
  });

  it('links a path whose steps are bold one by one', async () => {
    expect(await linksOf('- Open **Settings** → **Tracker Keys** → *Connect Jira* now')).toEqual(JIRA);
    // Formatting cuts this name, so it is two links to one place.
    expect(await linksOf('Settings → **Tracker** Keys')).toEqual([
      ['Settings', '/settings'], ['Tracker', '/settings#tracker-keys'], [' Keys', '/settings#tracker-keys'],
    ]);
  });

  it('keeps an unknown name as text', async () => {
    expect(await linksOf('Open Settings → Tracker Keys → Fancy thing')).toEqual(JIRA.slice(0, 2));
    expect(await linksOf('Open Settings → Fancy thing')).toEqual([]);
    expect(await linksOf('Open Settings.')).toEqual([]);
  });

  it('keeps code blocks and inline code as text', async () => {
    expect(await linksOf('```\nSettings → Network\n```')).toEqual([]);
    expect(await linksOf('Open `Settings → Network` or Settings → `Network`')).toEqual([]);
  });

  it('links a former section name', async () => {
    expect(await linksOf('Open Settings → Roles')).toEqual([['Settings', '/settings'], ['Roles', '/settings#model-routing']]);
  });

  it('leaves a link, and a path in a previewed file, alone', async () => {
    expect(await linksOf('[Settings → Network](https://example.com/)')).toEqual([['Settings → Network', 'https://example.com/']]);
    expect(await linksOf('Open Settings → Network', { docLocation: { rootId: 'r', path: 'README.md' } })).toEqual([]);
  });
});

describe('remarkSettingsPaths (PAN-7826)', () => {
  it('does not walk a message that names no setting', () => {
    const tree = { type: 'root', get children(): never { throw new Error('walked'); } };
    expect(() => remarkSettingsPaths()(tree, 'Nothing about it here')).not.toThrow();
    expect(() => remarkSettingsPaths()(tree, 'Settings')).toThrow('walked');
  });
});
