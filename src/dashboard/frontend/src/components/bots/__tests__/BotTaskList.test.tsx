import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ loadBotTasks: vi.fn() }));

vi.mock('../botTasksApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../botTasksApi')>()),
  loadBotTasks: api.loadBotTasks,
}));

import { BotTaskList } from '../BotTaskList';
import type { BotTaskRow } from '../botTasksApi';
import { OWN_ISSUE_URL, renderWithDrawer } from '../../issue-link/__tests__/drawerWindow';

function task(overrides: Partial<BotTaskRow>): BotTaskRow {
  const now = Date.now();
  return {
    id: 'task-1',
    bot: { clientId: 'odc_0123', name: 'ChatGPT' },
    sender: { kind: 'operator', id: null, label: 'the operator' },
    status: 'queued',
    text: 'Post the demo video',
    files: [],
    createdAt: new Date(now - 5 * 60_000).toISOString(),
    expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
    claimedAt: null,
    reportedAt: null,
    report: null,
    delivery: { state: 'none', error: null },
    ...overrides,
  };
}

function renderList() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <BotTaskList clientId="odc_0123" id="tasks-1" />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeEach(() => {
  api.loadBotTasks.mockReset();
});

describe('BotTaskList', () => {
  it('says when the bot has no tasks', async () => {
    api.loadBotTasks.mockResolvedValue([]);
    renderList();
    expect(await screen.findByText('No tasks sent to this bot yet.')).toBeTruthy();
    expect(screen.getByTestId('bot-task-list').id).toBe('tasks-1');
  });

  it('loads the tasks of the client id', async () => {
    api.loadBotTasks.mockResolvedValue([]);
    renderList();
    await screen.findByText('No tasks sent to this bot yet.');
    expect(api.loadBotTasks).toHaveBeenCalledWith('odc_0123');
  });

  it('renders a queued task with its sender, file count and expiry', async () => {
    api.loadBotTasks.mockResolvedValue([task({ files: [{ index: 1, name: 'v.mp4', bytes: 10 }, { index: 2, name: 'w.mp4', bytes: 10 }] })]);
    renderList();
    const row = await screen.findByTestId('bot-task-row');
    expect(row.getAttribute('data-status')).toBe('queued');
    expect(within(row).getByTestId('bot-task-badge').textContent).toBe('Queued');
    expect(row.textContent).toContain('Post the demo video');
    expect(row.textContent).toContain('from the operator');
    expect(row.textContent).toContain('2 files');
    expect(row.textContent).toContain('expires in');
  });

  it('renders a done report as plain text with only http(s) links as anchors', async () => {
    api.loadBotTasks.mockResolvedValue([
      task({
        status: 'done',
        report: { text: 'Posted.\nSee links.', links: ['https://youtu.be/x', 'javascript:alert(1)'], reason: null },
      }),
    ]);
    renderList();
    const row = await screen.findByTestId('bot-task-row');
    expect(row.getAttribute('data-status')).toBe('done');
    expect(within(row).getByTestId('bot-task-badge').textContent).toBe('Done');
    expect(row.textContent).not.toContain('expires');
    expect(within(row).getByTestId('bot-task-report').textContent).toBe('Posted.\nSee links.');
    const anchor = within(row).getByRole('link', { name: 'https://youtu.be/x' });
    expect(anchor.getAttribute('href')).toBe('https://youtu.be/x');
    expect(anchor.getAttribute('rel')).toBe('noreferrer noopener');
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(within(row).getAllByRole('link')).toHaveLength(1);
    const unsafe = within(row).getByText('javascript:alert(1)');
    expect(unsafe.closest('a')).toBeNull();
  });

  it('PAN-8088 needs-you-links.ac4: opens the drawer from a report link to an own issue', async () => {
    api.loadBotTasks.mockResolvedValue([task({ status: 'done', report: { text: null, links: [OWN_ISSUE_URL], reason: null } })]);
    const openIssue = renderWithDrawer(<BotTaskList clientId="odc_0123" id="tasks-1" />);
    expect(fireEvent.click(await screen.findByRole('link', { name: OWN_ISSUE_URL }))).toBe(false);
    expect(openIssue).toHaveBeenCalledExactlyOnceWith('PAN-8020', undefined, OWN_ISSUE_URL, undefined);
  });

  it('renders the failure reason of a failed task', async () => {
    api.loadBotTasks.mockResolvedValue([task({ status: 'failed', report: { text: null, links: [], reason: 'upload refused' } })]);
    renderList();
    expect((await screen.findByTestId('bot-task-reason')).textContent).toBe('Failed: upload refused');
    expect(screen.getByTestId('bot-task-badge').textContent).toBe('Failed');
  });

  it('shows a refused load in an alert', async () => {
    api.loadBotTasks.mockRejectedValue(new Error('not allowed (sender-not-allowed)'));
    renderList();
    expect((await screen.findByRole('alert')).textContent).toBe('not allowed (sender-not-allowed)');
  });
});
