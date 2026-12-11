import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

function renderMarkdown(node: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  return render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
}

// PAN-6382: builds a runtime fixture over minChars with a heading, a GFM
// table and a fenced code block, so the large-text guard tests never read a
// real PRD off disk.
function largeDoc(minChars: number): string {
  const head = '# Large PRD heading\n\n| Col A | Col B |\n| --- | --- |\n| a1 | b1 |\n\n```ts\nconst answer = 42;\n```\n\n';
  const para = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor.\n\n';
  return head + para.repeat(Math.ceil((minChars - head.length) / para.length) + 1);
}

describe('ChatMarkdown large text (PAN-6382)', () => {
  beforeEach(() => {
    wsTransportMock.request.mockReset();
    wsTransportMock.resolveFilePathExists.mockReset();
  });

  it('renders a chat message over 50,000 characters as plain text', async () => {
    renderMarkdown(<ChatMarkdown text={largeDoc(60_000)} useStreamdown={false} />);

    expect(await screen.findByText(/Large message \(\d+ KB\)/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Large PRD heading' })).toBeNull();
  });

  it('renders a document over 50,000 characters as markdown', async () => {
    renderMarkdown(<ChatMarkdown text={largeDoc(60_000)} variant="document" useStreamdown={false} />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Large PRD heading' })).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('const answer = 42;')).toBeInTheDocument();
    expect(screen.queryByText(/Large (message|document)/)).toBeNull();
  });

  it('falls back to plain text for a document over 500,000 characters', async () => {
    renderMarkdown(<ChatMarkdown text={largeDoc(510_000)} variant="document" useStreamdown={false} />);

    expect(await screen.findByText(/Large document \(\d+ KB\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Show full document/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('keeps chat text under 50,000 characters rendering as markdown', async () => {
    renderMarkdown(<ChatMarkdown text={largeDoc(10_000)} useStreamdown={false} />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Large PRD heading' })).toBeInTheDocument();
  });
});
