import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cloneElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WS_METHODS } from '@overdeck/contracts';

// PAN-1457: MarkdownFileLink chips now require a server-side existence check.
// Tests must mock the resolveFilePathExists RPC and wait for it to resolve.
const wsTransportMock = vi.hoisted(() => ({
  request: vi.fn(),
  resolveFilePathExists: vi.fn(),
}));

vi.mock('../../../lib/wsTransport', () => ({
  getTransport: () => wsTransportMock,
}));

// PAN-4644 review: a rejected ensureSyntaxTheme must not become an unhandled
// promise rejection — the code block should just keep its plain-text fallback.
vi.mock('../../../lib/syntaxTheme', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/syntaxTheme')>('../../../lib/syntaxTheme');
  return {
    ...actual,
    ensureSyntaxTheme: vi.fn().mockRejectedValue(new Error('registration failed')),
  };
});

import { ChatMarkdown } from '../ChatMarkdown';
import { _resetFilePathExistsCacheForTests } from '../../../lib/filePathExistsCache';
import { findNeedsYouPassageElement } from '../../../lib/needsYouPassage';

function mockExists(exists: boolean, kind: 'file' | 'dir' | null = 'file') {
  wsTransportMock.resolveFilePathExists.mockResolvedValue({ exists, kind });
  wsTransportMock.request.mockImplementation((connect: (client: Record<string, unknown>) => unknown) =>
    connect({
      [WS_METHODS.resolveFilePathExists]: wsTransportMock.resolveFilePathExists,
    }),
  );
}

function renderMarkdown(node: ReactElement, streamdownRenderer = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const withRenderer = (child: ReactElement) =>
    cloneElement(child as ReactElement<{ useStreamdown?: boolean }>, { useStreamdown: streamdownRenderer });
  const wrap = (child: ReactElement) => (
    <QueryClientProvider client={queryClient}>{withRenderer(child)}</QueryClientProvider>
  );
  const result = render(wrap(node));
  return {
    ...result,
    rerender: (next: ReactElement) => result.rerender(wrap(next)),
  };
}

describe('ChatMarkdown file links', () => {
  beforeEach(() => {
    _resetFilePathExistsCacheForTests();
    wsTransportMock.request.mockReset();
    wsTransportMock.resolveFilePathExists.mockReset();
  });

  it('renders bare assistant file paths as MarkdownFileLink chips once existence is confirmed', async () => {
    mockExists(true, 'file');
    renderMarkdown(<ChatMarkdown text="Open package.json:1 or /home/eltmon/project/src/App.tsx:42:5." cwd="/home/eltmon/project" />);

    expect(await screen.findByRole('link', { name: /project\/package\.json · L1/ })).toHaveClass('chat-markdown-file-link');
    expect(await screen.findByRole('link', { name: /project\/src\/App\.tsx · L42:C5/ })).toHaveClass('chat-markdown-file-link');
  });

  it('renders bare absolute paths as chips when cwd is unavailable once existence is confirmed', async () => {
    // Transcript surfaces (session replays, activity views) have no cwd;
    // absolute references must still become chips there — a plain anchor
    // would hand right-click to the browser's native link menu.
    mockExists(true, 'file');
    renderMarkdown(<ChatMarkdown text="Open /home/eltmon/project/src/App.tsx:42:5." cwd={undefined} />);

    expect(await screen.findByRole('link', { name: /App\.tsx · L42:C5/ })).toHaveClass('chat-markdown-file-link');
  });

  it('keeps bare relative paths as text when cwd is unavailable', () => {
    mockExists(true, 'file');
    renderMarkdown(<ChatMarkdown text="Open src/App.tsx:42:5." cwd={undefined} />);

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText('Open src/App.tsx:42:5.')).toBeInTheDocument();
  });

  it('renders file hrefs as MarkdownFileLink chips once existence is confirmed', async () => {
    mockExists(true, 'file');
    renderMarkdown(<ChatMarkdown text="Open [package.json:1](package.json:1)." cwd="/home/eltmon/project" />);

    const link = await screen.findByRole('link', { name: /project\/package\.json · L1/ });
    expect(link).toHaveClass('chat-markdown-file-link');
    expect(link).toHaveAttribute('href', '/home/eltmon/project/package.json:1');
  });

  describe('a picture path in code formatting (PAN-7375)', () => {
    it.each([['ReactMarkdown', false], ['Streamdown', true]])('is a chip when the file exists (%s)', async (_renderer, streamdown) => {
      mockExists(true, 'file');
      renderMarkdown(<ChatMarkdown text={'I saved `/home/eltmon/project/shots/50% done #2.png`.'} cwd="/home/eltmon/project" />, streamdown);

      const link = await screen.findByRole('link', { name: /50% done #2\.png/ });
      expect(link).toHaveClass('chat-markdown-file-link');
      expect(link).toHaveAttribute('href', '/home/eltmon/project/shots/50% done #2.png');
    });

    it('stays code when the file does not exist', async () => {
      mockExists(false, null);
      renderMarkdown(<ChatMarkdown text={'I saved `/home/eltmon/project/gone.png`.'} cwd="/home/eltmon/project" />);

      await waitFor(() => expect(wsTransportMock.resolveFilePathExists).toHaveBeenCalled());
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
      expect(screen.getByText('/home/eltmon/project/gone.png').tagName).toBe('CODE');
    });

    it.each([
      '/home/eltmon/project/src/App.tsx',
      '/home/eltmon/project/logo.svg',
      '/usr/bin/convert /tmp/a.png',
      '/tmp/a.png is ready',
      'open /tmp/a.png',
      'shots/a.png',
    ])('leaves `%s` as code', (code) => {
      mockExists(true, 'file');
      renderMarkdown(<ChatMarkdown text={`See \`${code}\`.`} cwd="/home/eltmon/project" />);

      expect(screen.getByText(code).tagName).toBe('CODE');
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
      expect(wsTransportMock.resolveFilePathExists).not.toHaveBeenCalled();
    });
  });

  it('preserves file-link chips through the Streamdown renderer path', async () => {
    mockExists(true, 'file');
    renderMarkdown(<ChatMarkdown text="Open [package.json:1](package.json:1)." cwd="/home/eltmon/project" />, true);

    const link = await screen.findByRole('link', { name: /project\/package\.json · L1/ });
    expect(link).toHaveClass('chat-markdown-file-link');
    expect(link).toHaveAttribute('href', '/home/eltmon/project/package.json:1');
  });

  it('keeps phantom paths like conv/2209 as plain text when existence check returns false', async () => {
    mockExists(false, null);
    renderMarkdown(<ChatMarkdown text="See conv/2209 for context." cwd="/home/eltmon/project" />);

    // Wait for the existence check to resolve, then confirm no chip rendered.
    await waitFor(() => expect(wsTransportMock.resolveFilePathExists).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: /conv\/2209/ })).not.toBeInTheDocument();
    expect(screen.getByText(/conv\/2209/)).toBeInTheDocument();
  });

  it('renders a file-like href as inert text when cwd is unavailable (PAN-5337)', () => {
    // A relative href cannot resolve to a file chip without a cwd, and it
    // must not reach TranscriptLink either, since the browser would resolve
    // it against /conv/<id> and 404 (PAN-5337 D9, FR-8, FR-11).
    renderMarkdown(<ChatMarkdown text="Open [package.json:1](package.json:1)." cwd={undefined} />);

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    const inert = screen.getByTestId('markdown-inert-link');
    expect(inert).toHaveTextContent('package.json:1');
  });

  it('keeps external links safe and blocks scriptable hrefs', () => {
    const { rerender } = renderMarkdown(<ChatMarkdown text="Visit [site](https://example.com)." cwd="/tmp/project" />);

    const external = screen.getByRole('link', { name: 'site' });
    expect(external).toHaveAttribute('href', 'https://example.com');
    expect(external).toHaveAttribute('target', '_blank');
    expect(external).toHaveAttribute('rel', 'noopener noreferrer');

    rerender(<ChatMarkdown text="Bad [link](javascript:alert(1))." cwd="/tmp/project" />);
    expect(screen.getByText('link').closest('a')).not.toHaveAttribute('href');
  });

  it('keeps Streamdown-rendered external links safe and blocks scriptable hrefs', async () => {
    // Preload streamdown so the React.lazy StreamdownRenderer resolves
    // synchronously and we actually exercise the streamdown path.
    await import('streamdown');

    const { rerender } = renderMarkdown(<ChatMarkdown text="Visit [site](https://example.com)." cwd="/tmp/project" />, true);

    await screen.findByRole('link', { name: 'site' });
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'site' })).toHaveAttribute('href', 'https://example.com/');
    });
    const external = screen.getByRole('link', { name: 'site' });
    expect(external).toHaveAttribute('target', '_blank');
    expect(external).toHaveAttribute('rel', 'noopener noreferrer');

    rerender(<ChatMarkdown text="Bad [link](javascript:alert(1))." cwd="/tmp/project" />);
    await waitFor(() => expect(screen.getByText(/link \[blocked\]/).closest('a')).toBeNull());
  });

  it('renders a fenced code block with its plain-text fallback when syntax theme registration rejects (PAN-4644 review)', async () => {
    mockExists(true, 'file');
    renderMarkdown(<ChatMarkdown text={'```ts\nconst x = 1;\n```'} cwd="/tmp/project" />);

    const pre = await screen.findByText('const x = 1;');
    expect(pre.closest('pre')).toBeInTheDocument();
  });

  it('findNeedsYouPassageElement locates the PAN-3290 li in real rendered markdown (PAN-6356)', () => {
    // No cwd: bare relative-looking paths (workspaces/feature-pan-3290) stay
    // plain text synchronously, so the li's textContent matches verbatim.
    const PAN_3290_ITEM = 'PAN-3290 has an empty leftover workspace, remove it or start the issue?';
    const PAN_3290_MESSAGE = [
      'Tick 41 summary.',
      '',
      '- PAN-3290 has an empty leftover workspace (workspaces/feature-pan-3290, no commits, no PR). Remove it, or start the issue?',
      '- PAN-6340 merged; the deploy ran clean.',
      '',
      'Bookmarks: PAN-6351 shipped the hover affordance on messages and a Bookmarks button in the conversation header, so bookmarks are now discoverable from every conversation. That closes the last open item in the bookmarks epic and leaves nothing pending on that front for the operator to decide today.',
      'flywheel-tick: tick=41 pick=none phase=watch in-flight=none needs-you=PAN-3290 has an empty leftover workspace, remove it or start the issue?',
    ].join('\n');

    const { container } = renderMarkdown(<ChatMarkdown text={PAN_3290_MESSAGE} cwd={undefined} />);

    const element = findNeedsYouPassageElement(container, PAN_3290_ITEM);
    expect(element?.tagName).toBe('LI');
    expect(element?.textContent?.startsWith('PAN-3290 has an empty leftover workspace')).toBe(true);
  });
});
