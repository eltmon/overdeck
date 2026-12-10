/**
 * MarkdownTab document-location tests (PAN-5337, WI-4) and front matter
 * list tests (PAN-5427, WI-2).
 */

import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExplorerListDirResult } from '@overdeck/contracts';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({ getTransport: () => ({ request: vi.fn(), resolveFilePathExists: vi.fn() }) }));

const rpc = vi.hoisted(() => ({ listDir: vi.fn() }));
vi.mock('../../../explorer/explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../explorer/explorer-rpc')>()),
  listDir: rpc.listDir,
}));

import { MarkdownTab } from '../MarkdownTab';
import { clearDocLinkTargetCache } from '../../../chat/docLinkTargets';
import { StageDeckProvider, type StageDeckContextValue } from '../../../Stage/StageDeckContext';

function deckValue(): StageDeckContextValue {
  return {
    deckKey: 'p',
    openOrFocusEditorPane: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openBeside: vi.fn(),
    openDock: vi.fn(),
  };
}

function renderTab(
  body: string,
  docLocation?: { rootId: string; path: string },
  frontMatter?: 'list' | 'hidden',
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <StageDeckProvider value={deckValue()}>
        <MarkdownTab body={body} docLocation={docLocation} frontMatter={frontMatter} />
      </StageDeckProvider>
    </QueryClientProvider>,
  );
}

function listing(entries: ExplorerListDirResult['entries']): ExplorerListDirResult {
  return { entries, truncated: false, absPath: '/abs' };
}

beforeEach(() => {
  rpc.listDir.mockReset();
  clearDocLinkTargetCache();
});

describe('MarkdownTab document location (PAN-5337)', () => {
  it('renders relative links inert without a document location', () => {
    renderTab('[Fort](fort3d.md)');

    expect(screen.getByTestId('markdown-inert-link')).toBeInTheDocument();
    expect(document.querySelector('a')).toBeNull();
  });

  it('passes the document location so a relative link resolves', async () => {
    rpc.listDir.mockResolvedValue(
      listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]),
    );

    renderTab('[Fort](fort3d.md)', { rootId: 'project:p', path: 'docs/index.md' });

    const link = await screen.findByRole('link', { name: 'Fort' });
    expect(link).toHaveAttribute('data-doc-link-state', 'file');
  });
});

describe('MarkdownTab large body (PAN-6382)', () => {
  it('renders a body over 50,000 characters as markdown, not the large-message fallback', () => {
    const head = '# Large PRD heading\n\n| Col A | Col B |\n| --- | --- |\n| a1 | b1 |\n\n';
    const para = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor.\n\n';
    const body = head + para.repeat(Math.ceil((60_000 - head.length) / para.length) + 1);

    renderTab(body);

    expect(screen.getByRole('heading', { name: 'Large PRD heading' })).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.queryByText(/Large message/)).toBeNull();
  });
});

const MISSION_CONTROL_BODY = [
  '---',
  'title: Mission Control',
  'description: Unified monitoring dashboard for projects, features, and AI agent activity',
  '---',
  '',
  '# Mission Control',
].join('\n');

describe('MarkdownTab front matter (PAN-5427)', () => {
  it('renders the front matter list above the heading, with docLocation', () => {
    rpc.listDir.mockResolvedValue(listing([]));
    renderTab(MISSION_CONTROL_BODY, { rootId: 'project:p', path: 'features/mission-control.mdx' });

    const list = screen.getByTestId('markdown-front-matter');
    expect(list).toHaveTextContent('title');
    expect(list).toHaveTextContent('Mission Control');
    expect(list).toHaveTextContent('description');
    expect(list).toHaveTextContent('Unified monitoring dashboard for projects, features, and AI agent activity');
    const dts = list.querySelectorAll('dt');
    expect(dts[0]).toHaveTextContent('title');
    expect(dts[1]).toHaveTextContent('description');

    const heading = screen.getByRole('heading', { name: 'Mission Control' });
    expect(list.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    for (const p of document.querySelectorAll('p')) {
      expect(p.textContent).not.toContain('title: Mission Control');
    }
    expect(document.querySelector('hr')).toBeNull();
  });

  it('renders the front matter list without docLocation', () => {
    renderTab(MISSION_CONTROL_BODY);

    expect(screen.getByTestId('markdown-front-matter')).toBeInTheDocument();
    for (const p of document.querySelectorAll('p')) {
      expect(p.textContent).not.toContain('title: Mission Control');
    }
    expect(document.querySelector('hr')).toBeNull();
  });

  it('frontMatter hidden renders the body without the front matter list', () => {
    renderTab(MISSION_CONTROL_BODY, undefined, 'hidden');

    expect(screen.queryByTestId('markdown-front-matter')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Mission Control' })).toBeInTheDocument();
  });

  it('still renders a mid-document "---" as an hr and skips the front matter list', () => {
    renderTab('# A\n\ntext\n\n---\n\nmore');

    expect(document.querySelector('hr')).not.toBeNull();
    expect(screen.queryByTestId('markdown-front-matter')).toBeNull();
  });

  it('renders no list for a fenced block with no key line, and still renders the hr', () => {
    renderTab('---\nSome prose\n---\n');

    expect(screen.queryByTestId('markdown-front-matter')).toBeNull();
    expect(document.querySelector('hr')).not.toBeNull();
  });

  it('renders the list with no empty-state label for a front-matter-only body', () => {
    renderTab('---\ntitle: X\n---\n');

    expect(screen.getByTestId('markdown-front-matter')).toBeInTheDocument();
    expect(screen.queryByTestId('markdown-tab-empty')).toBeNull();
  });
});

const README_LOGO_BODY = [
  '<div align="center">',
  '',
  '<picture>',
  '  <source media="(prefers-color-scheme: dark)" srcset="logo/overdeck-dark.svg">',
  '  <img src="logo/overdeck-light.svg" alt="Overdeck" width="300">',
  '</picture>',
  '',
  '**The IDE for the agent era**',
  '',
  '</div>',
  '',
].join('\n');

describe('MarkdownTab raw HTML (PAN-5430)', () => {
  it('renders the README logo block as a picture', () => {
    renderTab(README_LOGO_BODY, { rootId: 'project:overdeck', path: 'README.md' });

    const img = screen.getByRole('img', { name: 'Overdeck' });
    expect(img).toHaveAttribute(
      'src',
      '/api/explorer/download?root=project%3Aoverdeck&path=logo%2Foverdeck-light.svg&inline=1',
    );
    const source = document.querySelector('div[align="center"] picture source');
    expect(source).toHaveAttribute(
      'srcset',
      '/api/explorer/download?root=project%3Aoverdeck&path=logo%2Foverdeck-dark.svg&inline=1',
    );

    const text = screen.getByTestId('markdown-tab').textContent ?? '';
    expect(text).not.toContain('<div');
    expect(text).not.toContain('<picture');
    expect(text).not.toContain('</div>');
    expect(text).not.toContain('<source');
  });

  it('drops scripts, handlers, styles, frames and javascript links', () => {
    const body = [
      '<script>alert(1)</script>',
      '',
      '<img src="x.png" onerror="alert(2)" alt="x">',
      '',
      '<style>body{color:red}</style>',
      '',
      '<iframe src="https://example.com">IFRAME</iframe>',
      '',
      '<a href="javascript:alert(3)">bad</a>',
      '',
    ].join('\n');

    renderTab(body, { rootId: 'project:overdeck', path: 'README.md' });

    expect(document.querySelector('script, style, iframe')).toBeNull();
    expect(document.querySelector('[onerror]')).toBeNull();
    const text = screen.getByTestId('markdown-tab').textContent ?? '';
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('color:red');
    expect(text).not.toContain('IFRAME');
    for (const a of document.querySelectorAll('a')) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
    }
  });

  it("resolves Markdown images against the file's folder", () => {
    renderTab('![Shot](img/shot.png) ![Out](../../x.png)', { rootId: 'project:overdeck', path: 'docs/guide.md' });

    expect(screen.getByRole('img', { name: 'Shot' })).toHaveAttribute(
      'src',
      '/api/explorer/download?root=project%3Aoverdeck&path=docs%2Fimg%2Fshot.png&inline=1',
    );
    expect(screen.getByRole('img', { name: 'Out' })).not.toHaveAttribute('src');
  });

  it('keeps heading slugs and line links next to HTML', async () => {
    rpc.listDir.mockResolvedValue(
      listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]),
    );

    renderTab('<kbd>Ctrl</kbd>\n\n## Install\n\n[At](fort3d.md:12)\n', {
      rootId: 'project:p',
      path: 'docs/index.md',
    });

    const heading = screen.getByRole('heading', { name: 'Install' });
    expect(heading).toHaveAttribute('data-heading-slug', 'install');
    expect(document.querySelector('kbd')).toHaveTextContent('Ctrl');
    const link = await screen.findByRole('link', { name: 'At' });
    expect(link).toHaveAttribute('data-doc-link-state', 'file');
  });

  it('unwraps MDX component tags and keeps their text', () => {
    renderTab('<Note>Note body</Note>\n', { rootId: 'project:overdeck', path: 'docs/a.mdx' });

    const text = screen.getByTestId('markdown-tab').textContent ?? '';
    expect(text).toContain('Note body');
    expect(text).not.toContain('<Note>');
  });
});
