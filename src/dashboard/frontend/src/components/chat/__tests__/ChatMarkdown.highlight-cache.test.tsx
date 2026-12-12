/**
 * PAN-6445 — highlightCache holds sanitized Shiki HTML and is read while
 * streaming, so a cached block renders again without a second highlight or a
 * second DOMParser pass.
 */
import { render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const syntaxMocks = vi.hoisted(() => ({
  highlight: vi.fn(async () => '<pre class="shiki"><code><span style="color:#fff" onclick="alert(1)">x</span></code></pre>'),
}));

vi.mock('../../../lib/syntaxTheme', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/syntaxTheme')>('../../../lib/syntaxTheme');
  return {
    ...actual,
    ensureSyntaxTheme: vi.fn().mockResolvedValue('test-theme'),
    highlight: syntaxMocks.highlight,
  };
});

const { ChatMarkdown } = await import('../ChatMarkdown');

function renderMarkdown(node: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  return render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
}

function fenced(code: string): string {
  return ['```ts', code, '```'].join('\n');
}

async function shikiOutput(container: HTMLElement): Promise<HTMLElement> {
  let output: HTMLElement | null = null;
  await waitFor(() => {
    output = container.querySelector<HTMLElement>('pre.shiki')?.parentElement ?? null;
    expect(output).not.toBeNull();
  });
  return output!;
}

describe('ChatMarkdown highlightCache (PAN-6445)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    syntaxMocks.highlight.mockClear();
  });

  it('reuses sanitized HTML for a streaming render of a cached block', async () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const code = `const cachedWhileStreaming = ${Date.now()};`;

    const first = renderMarkdown(<ChatMarkdown text={fenced(code)} isStreaming={false} />);
    const firstOutput = await shikiOutput(first.container);
    expect(firstOutput.innerHTML).not.toContain('onclick');
    expect(firstOutput.innerHTML).toContain('color:#fff');
    const parsesAfterFirst = parseSpy.mock.calls.length;
    expect(syntaxMocks.highlight).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderMarkdown(<ChatMarkdown text={fenced(code)} isStreaming />);
    const secondOutput = await shikiOutput(second.container);
    expect(secondOutput.innerHTML).not.toContain('onclick');
    expect(syntaxMocks.highlight).toHaveBeenCalledTimes(1);
    expect(parseSpy.mock.calls.length).toBe(parsesAfterFirst);
  });

  it('does not cache a block highlighted while streaming', async () => {
    const code = `const streamedOnly = ${Date.now()};`;

    const first = renderMarkdown(<ChatMarkdown text={fenced(code)} isStreaming />);
    await shikiOutput(first.container);
    first.unmount();

    const second = renderMarkdown(<ChatMarkdown text={fenced(code)} isStreaming />);
    await shikiOutput(second.container);
    expect(syntaxMocks.highlight).toHaveBeenCalledTimes(2);
  });

  it('keeps a code block mounted when a parent passes a new docLocation object with the same fields', async () => {
    const code = `const docLocated = ${Date.now()};`;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const view = (rootId: string, path: string) => (
      <QueryClientProvider client={queryClient}>
        <ChatMarkdown text={fenced(code)} docLocation={{ rootId, path }} />
      </QueryClientProvider>
    );
    const { container, rerender } = render(view('root-1', 'docs/a.md'));
    const before = await shikiOutput(container);

    rerender(view('root-1', 'docs/a.md'));

    expect(container.querySelector('pre.shiki')?.parentElement).toBe(before);
    expect(syntaxMocks.highlight).toHaveBeenCalledTimes(1);
  });
});
