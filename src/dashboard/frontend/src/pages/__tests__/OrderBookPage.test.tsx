import { act, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrderBookStatus } from '@overdeck/contracts';

import type { OrderBookFindingView, OrderBookView } from '../../components/orders/types';
import { issueStateWords } from '../../lib/issueStateWords';
import { SETTINGS_SECTION_INTENT_KEY } from '../../lib/settingsSection';
import { useDashboardStore } from '../../lib/store';
import { OrderBookPage } from '../OrderBookPage';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

function render(ui: Parameters<typeof rtlRender>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

const at = '2026-11-22T12:00:00.000Z';

interface FixtureBook {
  id: string;
  name: string;
  status: OrderBookStatus;
  issues?: string[];
  /** Issue -> its prereqs. */
  prereqs?: Record<string, string[]>;
  finished?: boolean;
  /** Closed without their work being done. */
  abandoned?: string[];
  validation?: { blocks: OrderBookFindingView[]; warns: OrderBookFindingView[] };
}

/** The server's phase rule (PAN-5599): the running book, else the first ready book that isn't finished, is active. */
function withPhases(books: FixtureBook[]): OrderBookView[] {
  const live = books.filter((book) => book.status !== 'draft' && book.status !== 'complete');
  const active = live.find((book) => book.status === 'running') ?? live.find((book) => !book.finished);
  const numbered = live.filter((book) => book === active || !book.finished);
  const queue = active ? [active, ...numbered.filter((book) => book !== active)] : numbered;
  return books.map((book) => {
    const issues = book.issues ?? ['PAN-1'];
    const phase = book.status === 'complete' ? 'archived' : book.status === 'draft' ? 'draft' : book === active ? 'active' : 'queued';
    return {
      id: book.id,
      name: book.name,
      status: book.status,
      phase,
      queuePosition: (phase === 'active' || phase === 'queued') && queue.includes(book) ? queue.indexOf(book) + 1 : null,
      finished: book.finished ?? false,
      settings: { laneAConcurrency: 2, posture: 'open' },
      items: issues.map((issue, index) => ({
        issue,
        lane: 'A',
        order: index + 1,
        prereqs: book.prereqs?.[issue] ?? [],
        reVerify: false,
        addedAt: at,
        addedBy: 'operator',
      })),
      createdAt: at,
      updatedAt: at,
      progress: {
        total: issues.length,
        landed: book.finished ? issues.length : 0,
        drained: book.finished ?? false,
        items: issues.map((issue) => {
          const abandoned = book.abandoned?.includes(issue) ?? false;
          const closed = abandoned || (book.finished ?? false);
          return { issue, closed, parked: false, terminal: closed, ...(abandoned ? { abandoned } : {}) };
        }),
      },
      validation: book.validation ?? { blocks: [], warns: [] },
    };
  });
}

const projects = [
  { key: 'overdeck', name: 'Overdeck', path: '/home/dev/overdeck' },
  { key: 'mind-your-now', name: 'Mind Your Now', path: '/home/dev/myn' },
];

type Handler = (url: string, init?: RequestInit) => Promise<Response | undefined> | Response | undefined;

/** A fake orders API over `books`; `override` answers a request first when it returns a response. */
function fakeServer(books: FixtureBook[], options: { project?: string; override?: Handler } = {}) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json(projects);
    if (url === '/api/registered-projects/personal') return Response.json({ stars: [], lastUsed: {}, open: [] });
    if (url === '/api/flywheel/status') return Response.json({ run: 'running' });
    if (url.startsWith('/api/orders/backlog-candidates')) return Response.json({ candidates: [] });
    const overridden = await options.override?.(url, init);
    if (overridden) return overridden;
    const path = url.split('?')[0]!;
    if (path === '/api/orders' && (!init || init.method === undefined)) {
      return Response.json({ books: withPhases(books), ...(options.project ? { project: options.project } : {}) });
    }
    const match = /^\/api\/orders\/([^/]+)$/.exec(path);
    if (match && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { status?: OrderBookStatus };
      const book = books.find((entry) => entry.id === decodeURIComponent(match[1]!))!;
      if (body.status) book.status = body.status;
      return Response.json(withPhases(books).find((entry) => entry.id === book.id));
    }
    return Response.json({ error: `unexpected ${init?.method ?? 'GET'} ${url}` }, { status: 500 });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function bookRow(id: string): HTMLElement {
  return document.querySelector(`[data-book="${id}"]`) as HTMLElement;
}

function header(): HTMLElement {
  return document.querySelector('[data-section="OrderBookHeader"]') as HTMLElement;
}

const projectButton = () => screen.getByLabelText(/^Order book project: /);

/** Picks a project, or All projects, in the header. */
async function chooseProject(name: string): Promise<void> {
  fireEvent.click(projectButton());
  fireEvent.click(await within(screen.getByRole('dialog', { name: 'Choose a project' })).findByRole('menuitem', { name: new RegExp(name) }));
}

function patchBodies(fetchMock: ReturnType<typeof vi.fn>, id: string): unknown[] {
  return fetchMock.mock.calls
    .filter(([input, init]) => String(input).split('?')[0] === `/api/orders/${id}` && (init as RequestInit | undefined)?.method === 'PATCH')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

describe('OrderBookPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/orders');
  });

  it('opens Choose homes for every ticket of a home-missing problem (PAN-7807)', async () => {
    const issues = ['ACME-1', 'ACME-2', 'ACME-3'];
    const sharers = [{ key: 'analytics', name: 'Analytics' }, { key: 'monolith', name: 'Monolith' }];
    fakeServer([{ id: 'b1', name: 'Sprint', status: 'draft', issues, validation: { blocks: [{ code: 'home-missing', issue: 'ACME-1', issues, message: 'They have no home project.' }], warns: [] } }], {
      override: (url) => (url.startsWith('/api/issue-homes')
        ? Response.json({ shared: { ACME: sharers }, homes: {}, tickets: Object.fromEntries(issues.map((id) => [id, { status: 'missing', sharers, message: '', suggestion: null }])) })
        : undefined),
    });
    render(<OrderBookPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose homes' }));

    const dialog = await screen.findByRole('dialog', { name: 'Choose homes' });
    expect(await within(dialog).findAllByRole('combobox', { name: /^Home project of/ })).toHaveLength(3);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('selects the active book by default and the book named in ?book= when present', async () => {
    const books: FixtureBook[] = [
      { id: 'draft', name: 'Draft book', status: 'draft' },
      { id: 'active', name: 'Active book', status: 'ready' },
      { id: 'queued', name: 'Queued book', status: 'ready' },
      { id: 'old', name: 'Old book', status: 'complete' },
    ];
    fakeServer(books);
    const { unmount } = render(<OrderBookPage />);

    await waitFor(() => expect(bookRow('active')).toHaveAttribute('aria-current', 'true'));
    expect(within(header()).getByText('Active')).toBeInTheDocument();
    expect(screen.queryByText('Drained = run ends')).toBeNull();
    expect(screen.queryByRole('button', { name: /setup/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /progress/i })).toBeNull();
    expect(screen.queryByText('Book old')).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Add issues' })).toBeNull();
    unmount();

    window.history.replaceState(null, '', '/orders?book=draft');
    render(<OrderBookPage />);
    await waitFor(() => expect(bookRow('draft')).toHaveAttribute('aria-current', 'true'));
    fireEvent.click(within(header()).getByRole('button', { name: '+ Add issues' }));
    expect(screen.getByRole('complementary', { name: 'Add issues' })).toBeInTheDocument();
  });

  describe('the list beside Add issues (PAN-7687)', () => {
    const books = (): FixtureBook[] => [
      { id: 'active', name: 'Active book', status: 'ready' },
      { id: 'one', name: 'Draft one', status: 'draft' },
      { id: 'two', name: 'Draft two', status: 'draft' },
      { id: 'queued', name: 'Queued book', status: 'ready' },
      { id: 'old', name: 'Old book', status: 'complete' },
    ];
    const panel = () => screen.queryByRole('complementary', { name: 'Add issues' });
    const openPanel = () => fireEvent.click(within(header()).getByRole('button', { name: '+ Add issues' }));
    const choose = async (id: string) => {
      fireEvent.click(bookRow(id));
      await waitFor(() => expect(bookRow(id)).toHaveAttribute('aria-current', 'true'));
    };

    it('keeps the panel closed on opening', async () => {
      fakeServer(books());
      window.history.replaceState(null, '', '/orders?book=one');
      render(<OrderBookPage />);

      await waitFor(() => expect(bookRow('one')).toHaveAttribute('aria-current', 'true'));
      expect(panel()).toBeNull();
      expect(screen.queryByRole('button', { name: /4 books/ })).toBeNull();
      openPanel();
      expect(panel()).toBeInTheDocument();
      openPanel();
      expect(panel()).toBeNull();
    });

    it('closes the panel when another book is chosen and keeps it closed on return', async () => {
      fakeServer(books());
      window.history.replaceState(null, '', '/orders?book=one');
      render(<OrderBookPage />);
      await waitFor(() => expect(bookRow('one')).toHaveAttribute('aria-current', 'true'));

      openPanel();
      await choose('two');
      expect(panel()).toBeNull();
      await choose('one');
      expect(panel()).toBeNull();
    });

    it('folds the list to one line while issues are added', async () => {
      fakeServer(books());
      render(<OrderBookPage />);
      await waitFor(() => expect(bookRow('active')).toHaveAttribute('aria-current', 'true'));
      const list = () => screen.getByRole('navigation', { name: 'Order books', hidden: true }).parentElement!;
      expect(list()).not.toHaveClass('hidden');

      openPanel();
      const fold = screen.getByRole('button', { name: '▸ 4 books, 2 drafts' });
      expect(fold).toHaveAttribute('aria-expanded', 'false');
      expect(fold).toHaveAttribute('aria-controls', list().id);
      expect(list()).toHaveClass('hidden');

      fireEvent.click(fold);
      expect(screen.getByRole('button', { name: '▾ 4 books, 2 drafts' })).toHaveAttribute('aria-expanded', 'true');
      expect(list()).not.toHaveClass('hidden');

      // Folded again the next time the panel opens.
      openPanel();
      openPanel();
      expect(screen.getByRole('button', { name: '▸ 4 books, 2 drafts' })).toBeInTheDocument();
    });

    it('counts a finished draft as a book and not as a draft (PAN-7734)', async () => {
      fakeServer([
        { id: 'landed', name: 'Landed', status: 'draft', finished: true },
        { id: 'open', name: 'Open', status: 'draft' },
      ]);
      render(<OrderBookPage />);
      // The finished one is first in the answer and opens last.
      await waitFor(() => expect(bookRow('open')).toHaveAttribute('aria-current', 'true'));
      openPanel();
      expect(screen.getByRole('button', { name: '▸ 2 books, 1 draft' })).toBeInTheDocument();
    });

    it('leaves drafts out of the line when there are none', async () => {
      fakeServer([{ id: 'active', name: 'Active book', status: 'ready' }]);
      render(<OrderBookPage />);
      await waitFor(() => expect(bookRow('active')).toHaveAttribute('aria-current', 'true'));

      openPanel();
      expect(screen.getByRole('button', { name: '▸ 1 book' })).toBeInTheDocument();
    });

    it('opens the panel for a new book', async () => {
      const all = books();
      fakeServer(all, { override: (url, init) => {
        if (url.split('?')[0] !== '/api/orders' || init?.method !== 'POST') return undefined;
        all.push({ id: 'new', name: 'New one', status: 'draft', issues: [] });
        return Response.json(withPhases(all).at(-1));
      } });
      render(<OrderBookPage />);
      await waitFor(() => expect(bookRow('active')).toHaveAttribute('aria-current', 'true'));

      fireEvent.click(screen.getByRole('button', { name: '+ New book' }));
      fireEvent.change(screen.getByLabelText('Book name'), { target: { value: 'New one' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create book' }));

      await waitFor(() => expect(bookRow('new')).toHaveAttribute('aria-current', 'true'));
      expect(panel()).toBeInTheDocument();
    });
  });

  it('queues a draft and shows it as queued', async () => {
    const books: FixtureBook[] = [
      { id: 'active', name: 'Active book', status: 'ready' },
      { id: 'draft', name: 'Draft book', status: 'draft' },
    ];
    const fetchMock = fakeServer(books);
    window.history.replaceState(null, '', '/orders?book=draft');
    render(<OrderBookPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Queue book' }));
    await waitFor(() => expect(within(header()).getByText('Queued · #2')).toBeInTheDocument());
    expect(patchBodies(fetchMock, 'draft')).toEqual([{ status: 'ready' }]);
    expect(within(bookRow('draft')).getByText('#2')).toBeInTheDocument();
  });

  it('moves a queued book back to draft', async () => {
    const books: FixtureBook[] = [
      { id: 'active', name: 'Active book', status: 'ready' },
      { id: 'queued', name: 'Queued book', status: 'ready' },
    ];
    const fetchMock = fakeServer(books);
    window.history.replaceState(null, '', '/orders?book=queued');
    render(<OrderBookPage />);

    fireEvent.click(await within(await screen.findByRole('region', { name: 'Selected order book' })).findByRole('button', { name: 'Move back to draft' }));
    await waitFor(() => expect(within(header()).getByText('Draft')).toBeInTheDocument());
    expect(patchBodies(fetchMock, 'queued')).toEqual([{ status: 'draft' }]);
  });

  it('opens the next unfinished book as active and archives a finished queued book from its header', async () => {
    const books: FixtureBook[] = [
      { id: 'done', name: 'Finished book', status: 'ready', finished: true },
      { id: 'next', name: 'Next book', status: 'ready' },
    ];
    const fetchMock = fakeServer(books);
    window.history.replaceState(null, '', '/orders');
    render(<OrderBookPage />);

    await waitFor(() => expect(within(header()).getByText('Active')).toBeInTheDocument());
    expect(within(header()).getByRole('button', { name: 'Next book' })).toBeInTheDocument();

    fireEvent.click(within(bookRow('done')).getByText('Finished book'));
    await waitFor(() => expect(within(header()).getByRole('button', { name: 'Finished book' })).toBeInTheDocument());
    expect(within(header()).getByText('Finished')).toBeInTheDocument();
    expect(within(header()).getByText('Every issue has landed. The Flywheel skips this book. Archive it to tidy the list.')).toBeInTheDocument();

    fireEvent.click(within(header()).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(patchBodies(fetchMock, 'done')).toEqual([{ status: 'complete' }]));
  });

  describe('issues closed without their work (PAN-7627)', () => {
    const finding = { code: 'issue-abandoned', issue: 'PAN-2', message: 'PAN-2 was closed without its work being done. Remove it from the book, or reopen it.' };

    it('a draft lists the issue with a Remove button', async () => {
      const removed = vi.fn();
      const books: FixtureBook[] = [{ id: 'draft', name: 'Draft book', status: 'draft', issues: ['PAN-1', 'PAN-2'], abandoned: ['PAN-2'], validation: { blocks: [finding], warns: [] } }];
      fakeServer(books, { override: (url, init) => {
        if (init?.method !== 'DELETE') return undefined;
        removed(url);
        return Response.json(withPhases(books)[0]);
      } });
      render(<OrderBookPage />);

      const line = (await screen.findByText(finding.message)).closest('li')!;
      expect(within(header()).getByRole('button', { name: 'Queue book' })).toBeDisabled();
      fireEvent.click(within(line).getByRole('button', { name: 'Remove' }));
      await waitFor(() => expect(removed).toHaveBeenCalledWith('/api/orders/draft/items/PAN-2'));
    });

    it('an active book names it in the progress line and does not count it as waiting', async () => {
      fakeServer([{ id: 'active', name: 'Active book', status: 'ready', issues: ['PAN-1', 'PAN-2', 'PAN-3'], abandoned: ['PAN-2'], validation: { blocks: [], warns: [finding] } }]);
      render(<OrderBookPage />);

      expect(await screen.findByText('0 of 3 landed · 2 waiting · 1 closed, not done')).toBeInTheDocument();
    });
  });

  it('restores an archived book as a draft', async () => {
    const books: FixtureBook[] = [{ id: 'old', name: 'Old book', status: 'complete' }];
    const fetchMock = fakeServer(books);
    window.history.replaceState(null, '', '/orders?book=old');
    render(<OrderBookPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Restore as draft' }));
    await waitFor(() => expect(within(header()).getByText('Draft')).toBeInTheDocument());
    expect(patchBodies(fetchMock, 'old')).toEqual([{ status: 'draft' }]);
  });

  it('shows the server error when restore is refused', async () => {
    const books: FixtureBook[] = [
      { id: 'old', name: 'Old book', status: 'complete' },
      { id: 'b2', name: 'Live book', status: 'ready' },
    ];
    const message = 'Order book old cannot be restored: PAN-1 already belongs to order book b2';
    fakeServer(books, {
      override: (url, init) => (init?.method === 'PATCH' ? Response.json({ error: message }, { status: 409 }) : undefined),
    });
    window.history.replaceState(null, '', '/orders?book=old');
    render(<OrderBookPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Restore as draft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(within(header()).getByText('Archived')).toBeInTheDocument();
  });

  it('never shows the still-holds-the-active-slot notice', async () => {
    const books: FixtureBook[] = [
      { id: 'done', name: 'Finished book', status: 'ready', finished: true },
      { id: 'queued-done', name: 'Finished queued book', status: 'ready', finished: true },
    ];
    fakeServer(books);
    render(<OrderBookPage />);

    await waitFor(() => expect(within(header()).getByRole('button', { name: 'Finished book' })).toBeInTheDocument());
    expect(screen.queryByText(/holds the active slot/)).toBeNull();
    fireEvent.click(within(bookRow('queued-done')).getByText('Finished queued book'));
    await waitFor(() => expect(within(header()).getByRole('button', { name: 'Finished queued book' })).toBeInTheDocument());
    expect(screen.queryByText(/holds the active slot/)).toBeNull();
  });

  it('lists registered projects by name in the picker and defaults to the envelope project', async () => {
    fakeServer([{ id: 'active', name: 'Active book', status: 'ready' }], { project: 'overdeck' });
    render(<OrderBookPage />);

    await waitFor(() => expect(projectButton()).toHaveTextContent('Overdeck'));
    fireEvent.click(projectButton());
    const menu = within(screen.getByRole('dialog', { name: 'Choose a project' }));
    await menu.findByRole('menuitem', { name: /Overdeck/ });
    const rows = menu.getAllByRole('menuitem');
    expect(rows.map((row) => /All projects|Mind Your Now|Overdeck/.exec(row.textContent ?? '')?.[0])).toEqual(['All projects', 'Mind Your Now', 'Overdeck']);
    expect(rows[2]).toHaveAttribute('aria-current', 'true');
  });

  it('scopes every fetch to the selected project', async () => {
    const mynBooks: FixtureBook[] = [{ id: 'myn', name: 'MYN book', status: 'ready' }];
    const fetchMock = fakeServer([{ id: 'active', name: 'Active book', status: 'ready' }], {
      project: 'overdeck',
      override: (url, init) => {
        if (url === '/api/orders?project=mind-your-now') return Response.json({ books: withPhases(mynBooks), project: 'mind-your-now' });
        if (url === '/api/orders/myn?project=mind-your-now' && init?.method === 'PATCH') {
          mynBooks[0]!.status = 'draft';
          return Response.json(withPhases(mynBooks)[0]);
        }
        return undefined;
      },
    });
    render(<OrderBookPage />);

    await waitFor(() => expect(bookRow('active')).not.toBeNull());
    await chooseProject('Mind Your Now');
    await waitFor(() => expect(bookRow('myn')).not.toBeNull());
    expect(bookRow('active')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('project')).toBe('mind-your-now');

    fireEvent.click(within(header()).getByRole('button', { name: 'Move back to draft' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/orders/myn?project=mind-your-now', expect.objectContaining({ method: 'PATCH' })));
  });

  it('scopes the first read to a deep-linked project and shows it as the current selection', async () => {
    window.history.replaceState(null, '', '/orders?project=mind-your-now');
    const fetchMock = fakeServer([{ id: 'myn', name: 'MYN book', status: 'ready' }], { project: 'mind-your-now' });
    render(<OrderBookPage />);

    await waitFor(() => expect(bookRow('myn')).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/orders?project=mind-your-now', undefined);
    await waitFor(() => expect(projectButton()).toHaveTextContent('Mind Your Now'));
  });

  it('ignores a stale project-A list response that resolves after switching to project B', async () => {
    let resolveA: (() => void) | undefined;
    let resolveB: (() => void) | undefined;
    fakeServer([], {
      override: async (url) => {
        if (url === '/api/orders') {
          await new Promise<void>((resolve) => { resolveA = resolve; });
          return Response.json({ books: withPhases([{ id: 'a', name: 'Project A book', status: 'ready' }]), project: 'overdeck' });
        }
        if (url === '/api/orders?project=mind-your-now') {
          await new Promise<void>((resolve) => { resolveB = resolve; });
          return Response.json({ books: withPhases([{ id: 'b', name: 'Project B book', status: 'ready' }]), project: 'mind-your-now' });
        }
        return undefined;
      },
    });

    render(<OrderBookPage />);
    await waitFor(() => expect(resolveA).toBeDefined());
    await chooseProject('Mind Your Now');
    await waitFor(() => expect(resolveB).toBeDefined());

    resolveB!();
    await waitFor(() => expect(bookRow('b')).not.toBeNull());
    resolveA!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bookRow('b')).not.toBeNull();
    expect(bookRow('a')).toBeNull();
  });

  describe('All projects (PAN-7687)', () => {
    /** Two projects behind `all=1` and `?project=`. A test changes `answer` to change what `all=1` adds. */
    function twoProjects(byProject: Record<string, FixtureBook[]>, override?: Handler) {
      const names: Record<string, string> = { overdeck: 'Overdeck', 'mind-your-now': 'Mind Your Now' };
      const answer = { reading: 0, failed: [] as unknown[] };
      const full = (key: string) => withPhases(byProject[key]!).map((book) => ({ ...book, project: key, projectName: names[key] }));
      const fetchMock = fakeServer([], { override: async (url, init) => {
        const early = await override?.(url, init);
        if (early) return early;
        const { pathname, searchParams } = new URL(url, 'http://localhost');
        const key = searchParams.get('project') ?? 'overdeck';
        if (pathname === '/api/orders' && !init?.method) {
          if (searchParams.get('all') !== '1') return Response.json({ project: key, projectName: names[key], books: full(key) });
          const rows = Object.keys(byProject).flatMap(full).map(({ id, name, project, projectName, phase, queuePosition, finished, items, progress, settings, validation }) => ({
            id, name, project, projectName, phase, queuePosition, finished, items,
            ...(phase === 'archived' ? {} : { progress, settings, ...(phase === 'draft' ? { validation } : {}) }),
          }));
          return Response.json({ books: rows, ...answer });
        }
        const id = decodeURIComponent(pathname.split('/')[3] ?? '');
        if (id && pathname === `/api/orders/${id}` && !init?.method) {
          const found = Object.keys(byProject).flatMap(full).find((book) => book.id === id);
          return found ? Response.json(found) : Response.json({ error: `Order book not found: ${id}` }, { status: 404 });
        }
        const body = init?.body ? JSON.parse(String(init.body)) as { status?: OrderBookStatus; name?: string } : {};
        if (init?.method === 'POST' && pathname === '/api/orders') {
          byProject[key]!.push({ id: 'created', name: body.name!, status: 'draft', issues: [] });
          return Response.json(full(key).at(-1));
        }
        if (init?.method === 'PATCH') {
          byProject[key]!.find((book) => book.id === id)!.status = body.status!;
          return Response.json(full(key).find((book) => book.id === id));
        }
        return undefined;
      } });
      return { fetchMock, answer };
    }

    const rowIn = (project: string, id: string) => document.querySelector(`[data-project="${project}"][data-book="${id}"]`) as HTMLElement;
    const listed = () => [...document.querySelectorAll('[data-book]')].map((row) => `${row.getAttribute('data-project')}/${row.getAttribute('data-book')}`);
    const writes = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method).map(([input, init]) => `${(init as RequestInit).method} ${String(input)}`);
    const books = (): Record<string, FixtureBook[]> => ({
      overdeck: [
        { id: 'od-draft', name: 'Overdeck draft', status: 'draft' },
        { id: 'od-active', name: 'Overdeck active', status: 'ready' },
        { id: 'od-next', name: 'Overdeck next', status: 'ready' },
        { id: 'od-old', name: 'Overdeck old', status: 'complete', issues: ['PAN-1', 'PAN-2'] },
      ],
      'mind-your-now': [
        { id: 'myn-active', name: 'MYN active', status: 'ready' },
        { id: 'myn-draft', name: 'MYN draft', status: 'draft' },
      ],
    });

    beforeEach(() => window.history.replaceState(null, '', '/orders?all=1'));

    it('lists the books of two projects with active and queued ones first', async () => {
      twoProjects(books());
      render(<OrderBookPage />);

      await waitFor(() => expect(rowIn('mind-your-now', 'myn-active')).toHaveAttribute('aria-current', 'true'));
      expect(projectButton()).toHaveTextContent('All projects');
      expect(listed()).toEqual(['mind-your-now/myn-active', 'overdeck/od-active', 'overdeck/od-next', 'mind-your-now/myn-draft', 'overdeck/od-draft']);
      expect(within(rowIn('overdeck', 'od-next')).getByText('Overdeck')).toHaveAttribute('title', 'Overdeck');
      expect(rowIn('overdeck', 'od-next')).toHaveTextContent('#2');
      expect(rowIn('overdeck', 'od-draft')).toHaveTextContent('ready to queue');

      fireEvent.click(screen.getByRole('button', { name: '▸ Archived (1)' }));
      expect(within(rowIn('overdeck', 'od-old')).getByText('2 issues')).toBeInTheDocument();
      // The open project answers with what landed; the row still says the same.
      fireEvent.click(rowIn('overdeck', 'od-old'));
      await waitFor(() => expect(within(header()).getByText('Archived')).toBeInTheDocument());
      expect(within(rowIn('overdeck', 'od-old')).getByText('2 issues')).toBeInTheDocument();
    });

    it('sends a change to the project of the open book', async () => {
      const all = books();
      all.overdeck![1]!.status = 'running';
      const { fetchMock } = twoProjects(all);
      render(<OrderBookPage />);
      await waitFor(() => expect(rowIn('overdeck', 'od-draft')).not.toBeNull());

      fireEvent.click(rowIn('overdeck', 'od-draft'));
      await waitFor(() => expect(within(header()).getByText('Draft')).toBeInTheDocument());
      expect(window.location.search).toBe('?all=1&project=overdeck&book=od-draft');
      fireEvent.click(within(header()).getByRole('button', { name: '+ Add issues' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/orders/backlog-candidates?limit=10&project=overdeck', undefined));
      expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequence?project=overdeck');

      fireEvent.click(within(header()).getByRole('button', { name: 'Queue book' }));
      await waitFor(() => expect(rowIn('overdeck', 'od-draft')).toHaveTextContent('#2'));
      expect(writes(fetchMock)).toEqual(['PATCH /api/orders/od-draft?project=overdeck']);
    });

    it('shows a late answer in the project it was sent to', async () => {
      const all = books();
      let answerNow: () => void = () => {};
      const { fetchMock } = twoProjects(all, async (_url, init) => {
        if (init?.method === 'PATCH') await new Promise<void>((resolve) => { answerNow = resolve; });
        return undefined;
      });
      window.history.replaceState(null, '', '/orders?all=1&project=overdeck&book=od-active');
      render(<OrderBookPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Move back to draft' }));
      await waitFor(() => expect(writes(fetchMock)).toHaveLength(1));

      fireEvent.click(rowIn('mind-your-now', 'myn-draft'));
      await waitFor(() => expect(rowIn('mind-your-now', 'myn-draft')).toHaveAttribute('aria-current', 'true'));
      answerNow();

      await waitFor(() => expect(rowIn('overdeck', 'od-active')).toHaveTextContent('Draft'));
      expect(rowIn('mind-your-now', 'od-active')).toBeNull();
      expect(rowIn('mind-your-now', 'myn-draft')).toHaveAttribute('aria-current', 'true');
      expect(writes(fetchMock)).toEqual(['PATCH /api/orders/od-active?project=overdeck']);
    });

    it('keeps two books with the same ID apart', async () => {
      twoProjects({
        overdeck: [{ id: 'same', name: 'Overdeck same', status: 'draft' }],
        'mind-your-now': [{ id: 'same', name: 'MYN same', status: 'draft' }],
      });
      render(<OrderBookPage />);
      await waitFor(() => expect(rowIn('mind-your-now', 'same')).toHaveAttribute('aria-current', 'true'));
      expect(rowIn('overdeck', 'same')).not.toHaveAttribute('aria-current');
      fireEvent.click(await within(await screen.findByRole('region', { name: 'Selected order book' })).findByRole('button', { name: '+ Add issues' }));
      expect(screen.getByRole('complementary', { name: 'Add issues' })).toBeInTheDocument();

      fireEvent.click(rowIn('overdeck', 'same'));

      await waitFor(() => expect(within(header()).getByRole('button', { name: 'Overdeck same' })).toBeInTheDocument());
      expect(rowIn('mind-your-now', 'same')).not.toHaveAttribute('aria-current');
      expect(screen.queryByRole('complementary', { name: 'Add issues' })).toBeNull();
    });

    it('asks for the project of a new book', async () => {
      const all = { ...books(), 'mind-your-now': [] as FixtureBook[] };
      const { fetchMock } = twoProjects(all);
      render(<OrderBookPage />);
      await waitFor(() => expect(rowIn('overdeck', 'od-active')).toHaveAttribute('aria-current', 'true'));

      fireEvent.click(screen.getByRole('button', { name: '+ New book' }));
      fireEvent.change(screen.getByLabelText('Book name'), { target: { value: 'First one' } });
      const create = screen.getByRole('button', { name: 'Create book' });
      expect(create).toBeDisabled();
      const picker = screen.getByLabelText('Project of the new book: Choose a project');
      expect(picker).toHaveTextContent('Choose a project');
      fireEvent.click(picker);
      const menu = screen.getByRole('dialog', { name: 'Choose a project' });
      const row = await within(menu).findByRole('menuitem', { name: /Mind Your Now/ });
      expect(within(menu).queryByRole('menuitem', { name: /All projects/ })).toBeNull();
      fireEvent.click(row);
      expect(create).toBeEnabled();
      fireEvent.click(create);

      await waitFor(() => expect(rowIn('mind-your-now', 'created')).toHaveAttribute('aria-current', 'true'));
      expect(writes(fetchMock)).toEqual(['POST /api/orders?project=mind-your-now']);
      expect(await screen.findByRole('complementary', { name: 'Add issues' })).toBeInTheDocument();
    });

    it('shows which projects are still being read or failed', async () => {
      const { answer } = twoProjects(books());
      answer.reading = 12;
      answer.failed = [{ project: 'broken', projectName: 'Broken', message: 'Could not parse order book x' }];
      render(<OrderBookPage />);

      expect(await screen.findByText('Reading the books of 12 more projects…')).toBeInTheDocument();
      expect(screen.getByText('The books of Broken could not be read: Could not parse order book x')).toBeInTheDocument();
      await waitFor(() => expect(rowIn('mind-your-now', 'myn-active')).toHaveAttribute('aria-current', 'true'));
      fireEvent.click(await within(await screen.findByRole('region', { name: 'Selected order book' })).findByRole('button', { name: '+ Add issues' }));
      expect(window.location.search).toBe('?all=1&project=mind-your-now&book=myn-active');
      // It asks again after a second instead of fifteen.
      answer.reading = 0;
      await waitFor(() => expect(screen.queryByText(/Reading the books of/)).toBeNull(), { timeout: 3_000 });
    });

    it('says that no book is active in any project', async () => {
      twoProjects({ overdeck: [{ id: 'od-draft', name: 'Overdeck draft', status: 'draft' }], 'mind-your-now': [] });
      render(<OrderBookPage />);

      expect(await screen.findByText('No book is active in any project.')).toBeInTheDocument();
      await waitFor(() => expect(rowIn('overdeck', 'od-draft')).toHaveAttribute('aria-current', 'true'));
    });

    it('keeps the open book between All projects and its project', async () => {
      window.history.replaceState(null, '', '/orders?project=mind-your-now');
      twoProjects(books());
      render(<OrderBookPage />);
      await waitFor(() => expect(bookRow('myn-draft')).not.toBeNull());
      fireEvent.click(bookRow('myn-draft'));

      await chooseProject('All projects');
      await waitFor(() => expect(rowIn('overdeck', 'od-active')).not.toBeNull());
      expect(rowIn('mind-your-now', 'myn-draft')).toHaveAttribute('aria-current', 'true');
      expect(window.location.search).toBe('?project=mind-your-now&book=myn-draft&all=1');

      await chooseProject('Overdeck');
      await waitFor(() => expect(bookRow('od-active')).toHaveAttribute('aria-current', 'true'));
      expect(rowIn('mind-your-now', 'myn-draft')).toBeNull();
      expect(window.location.search).toBe('?project=overdeck');
    });

    const requested = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.startsWith('/api/orders'));

    it('keeps All projects and the open book after a reload', async () => {
      twoProjects(books());
      const { unmount } = render(<OrderBookPage />);
      await waitFor(() => expect(rowIn('overdeck', 'od-draft')).not.toBeNull());
      fireEvent.click(rowIn('overdeck', 'od-draft'));
      await waitFor(() => expect(within(header()).getByText('Draft')).toBeInTheDocument());
      expect(window.location.search).toBe('?all=1&project=overdeck&book=od-draft');
      unmount();

      render(<OrderBookPage />);

      await waitFor(() => expect(rowIn('overdeck', 'od-draft')).toHaveAttribute('aria-current', 'true'));
      expect(projectButton()).toHaveTextContent('All projects');
      expect(rowIn('mind-your-now', 'myn-active')).not.toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('opens an old link in the project that has the book', async () => {
      window.history.replaceState(null, '', '/orders?book=myn-draft');
      const { fetchMock } = twoProjects(books());
      const { unmount } = render(<OrderBookPage />);

      await waitFor(() => expect(rowIn('mind-your-now', 'myn-draft')).toHaveAttribute('aria-current', 'true'));
      expect(projectButton()).toHaveTextContent('Mind Your Now');
      expect(window.location.search).toBe('?book=myn-draft&project=mind-your-now');
      expect(requested(fetchMock)).toEqual(['/api/orders', '/api/orders/myn-draft', '/api/orders?project=mind-your-now']);
      // Another book of that project stays in that project.
      fireEvent.click(rowIn('mind-your-now', 'myn-active'));
      await waitFor(() => expect(rowIn('mind-your-now', 'myn-active')).toHaveAttribute('aria-current', 'true'));
      expect(window.location.search).toBe('?book=myn-active&project=mind-your-now');
      unmount();

      // The server's own project has this one, so nothing else is asked.
      window.history.replaceState(null, '', '/orders?book=od-draft');
      const own = twoProjects(books());
      render(<OrderBookPage />);
      await waitFor(() => expect(bookRow('od-draft')).toHaveAttribute('aria-current', 'true'));
      expect(requested(own.fetchMock)).toEqual(['/api/orders']);
    });

    it('says that the book of a link is gone', async () => {
      window.history.replaceState(null, '', '/orders?project=mind-your-now&book=lost');
      twoProjects(books());
      const { unmount } = render(<OrderBookPage />);

      expect(await screen.findByText('The book in this link is not in Mind Your Now any more.')).toBeInTheDocument();
      expect(rowIn('mind-your-now', 'myn-active')).toHaveAttribute('aria-current', 'true');
      fireEvent.click(rowIn('mind-your-now', 'myn-draft'));
      expect(screen.queryByText(/The book in this link/)).toBeNull();
      unmount();

      window.history.replaceState(null, '', '/orders?book=lost');
      const { fetchMock } = twoProjects(books());
      render(<OrderBookPage />);
      expect(await screen.findByText('The book in this link was not found in any project.')).toBeInTheDocument();
      expect(rowIn('overdeck', 'od-active')).toHaveAttribute('aria-current', 'true');
      expect(requested(fetchMock)).toEqual(['/api/orders', '/api/orders/lost']);
    });

    it('shows the server\'s own text when the search for a book fails', async () => {
      window.history.replaceState(null, '', '/orders?book=lost');
      twoProjects(books(), async (url) => (url === '/api/orders/lost' ? Response.json({ error: 'Could not parse order book x' }, { status: 500 }) : undefined));
      render(<OrderBookPage />);

      expect(await screen.findByText('Could not parse order book x')).toBeInTheDocument();
      expect(rowIn('overdeck', 'od-active')).toHaveAttribute('aria-current', 'true');
    });

    it('says that the project of a link is gone and offers all projects', async () => {
      const gone = 'The project "retired" is not registered in Overdeck any more.';
      window.history.replaceState(null, '', '/orders?project=retired&book=b');
      const { fetchMock } = twoProjects(books());
      const { unmount } = render(<OrderBookPage />);

      expect(await screen.findByText(gone)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '+ New book' })).toBeNull();
      expect(requested(fetchMock)).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Show all projects' }));
      await waitFor(() => expect(rowIn('mind-your-now', 'myn-active')).toHaveAttribute('aria-current', 'true'));
      expect(window.location.search).toBe('?all=1');
      expect(screen.queryByText(gone)).toBeNull();
      unmount();

      window.history.replaceState(null, '', '/orders?all=1&project=retired&book=b');
      const all = twoProjects(books());
      render(<OrderBookPage />);
      expect(await screen.findByText(gone)).toBeInTheDocument();
      await waitFor(() => expect(rowIn('overdeck', 'od-active')).not.toBeNull());
      expect(requested(all.fetchMock)).toEqual(['/api/orders?all=1']);
    });
  });

  it('shows the word of each issue, and what the word does not say as a note (PAN-8028)', async () => {
    const states = { 'PAN-1': 'working', 'PAN-2': 'merged', 'PAN-3': 'closed' } as const;
    useDashboardStore.setState({
      derivedIssueStateByIssueId: Object.fromEntries(Object.entries(states).map(([issueId, state]) => [issueId, { issueId, state }])),
    });
    try {
      fakeServer([{ id: 'active', name: 'Active book', status: 'ready', issues: ['PAN-1', 'PAN-2', 'PAN-3'], abandoned: ['PAN-3'] }]);
      render(<OrderBookPage />);
      expect(await screen.findByText('1 of 3 landed · 1 in progress · 1 closed, not done')).toBeInTheDocument();
      const row = (issue: string) => within(document.querySelector(`[data-issue="${issue}"]`) as HTMLElement);
      expect(row('PAN-1').getByText('Building')).toBeInTheDocument();
      expect(row('PAN-3').getByText('Closed')).toBeInTheDocument();
      expect(row('PAN-3').getByText('not done')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '▸ Show 1 landed' }));
      expect(row('PAN-2').getByText(issueStateWords({ derived: { issueId: 'PAN-2', state: 'merged' }, standing: null, now: 0 }).text)).toBeInTheDocument();
    } finally {
      useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
    }
  });

  it('names a dependency prereq in the waiting row from the backlog sequence (PAN-6398)', async () => {
    const books: FixtureBook[] = [{ id: 'active', name: 'Active book', status: 'ready', issues: ['PAN-1', 'PAN-2'], prereqs: { 'PAN-2': ['PAN-1'] } }];
    fakeServer(books, {
      override: (url) => url === '/api/backlog/sequence'
        ? Response.json({
          nodes: [],
          edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
          zones: [],
        })
        : undefined,
    });
    render(<OrderBookPage />);

    await waitFor(() => expect(document.querySelector('[data-issue="PAN-2"]')).toHaveTextContent('Waiting for PAN-1 (dependency)'));
  });

  it('keeps the plain prereq note when the backlog sequence request fails (PAN-6398)', async () => {
    const books: FixtureBook[] = [{ id: 'active', name: 'Active book', status: 'ready', issues: ['PAN-1', 'PAN-2'], prereqs: { 'PAN-2': ['PAN-1'] } }];
    const fetchMock = fakeServer(books, {
      override: (url) => url === '/api/backlog/sequence' ? Response.json({ error: 'boom' }, { status: 500 }) : undefined,
    });
    render(<OrderBookPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequence'));
    await waitFor(() => expect(document.querySelector('[data-issue="PAN-2"]')).toHaveTextContent('Waiting for PAN-1'));
    expect(document.querySelector('[data-issue="PAN-2"]')).not.toHaveTextContent('(dependency)');
  });

  it('refetches books on the 15 second interval', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    window.history.replaceState(null, '', '/orders?project=mind-your-now');
    const fetchMock = fakeServer([{ id: 'myn', name: 'MYN book', status: 'ready' }], { project: 'mind-your-now' });
    render(<OrderBookPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const listReads = () => fetchMock.mock.calls.filter(([input]) => String(input) === '/api/orders?project=mind-your-now').length;
    expect(listReads()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(listReads()).toBe(2);
  });

  describe('PAN-6923: the problems box links to Tracker Keys', () => {
    it('renders Open Tracker Keys for a tracker-not-connected finding and opens Settings on click (ac1/ac2)', async () => {
      const books: FixtureBook[] = [{
        id: 'active',
        name: 'Active book',
        status: 'ready',
        validation: {
          blocks: [{
            code: 'tracker-not-connected',
            issue: 'GOTU-1',
            issues: ['GOTU-1'],
            settingsSection: 'tracker-keys',
            message: 'No connected tracker knows GOTU-1.',
          }],
          warns: [],
        },
      }];
      fakeServer(books);
      render(<OrderBookPage />);

      const link = await screen.findByRole('link', { name: 'Open Tracker Keys' });
      expect(link).toHaveAttribute('href', '/settings#tracker-keys');

      fireEvent.click(link);
      await waitFor(() => expect(window.location.pathname).toBe('/settings'));
      expect(sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY)).toBe('tracker-keys');
    });

    it('shows "1 warning for this book" for a draft book with only a warning (ac3)', async () => {
      const books: FixtureBook[] = [{
        id: 'draft',
        name: 'Draft book',
        status: 'draft',
        validation: {
          blocks: [],
          warns: [{ code: 'foreign-project', issue: 'MYN-1', message: 'MYN-1 belongs to project MYN, not Overdeck. Its work runs in MYN.' }],
        },
      }];
      fakeServer(books);
      window.history.replaceState(null, '', '/orders?book=draft');
      render(<OrderBookPage />);

      await waitFor(() => expect(screen.getByText('1 warning for this book')).toBeInTheDocument());
      expect(screen.queryByText(/to fix before you can queue/)).toBeNull();
    });

    it('counts only blocks in the draft heading when a warning is also present (ac4)', async () => {
      const books: FixtureBook[] = [{
        id: 'draft',
        name: 'Draft book',
        status: 'draft',
        validation: {
          blocks: [{ code: 'issue-not-open', issue: 'PAN-1', message: 'PAN-1 could not be found. Correct the number or remove it from the book.' }],
          warns: [{ code: 'foreign-project', issue: 'MYN-1', message: 'MYN-1 belongs to project MYN, not Overdeck. Its work runs in MYN.' }],
        },
      }];
      fakeServer(books);
      window.history.replaceState(null, '', '/orders?book=draft');
      render(<OrderBookPage />);

      await waitFor(() => expect(screen.getByText('1 thing to fix before you can queue this book')).toBeInTheDocument());
    });
  });
});
