import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const api = vi.hoisted(() => ({ sendBotTask: vi.fn() }));

vi.mock('../botTasksApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../botTasksApi')>()),
  sendBotTask: api.sendBotTask,
}));

import type { McpSignIn } from '../../Settings/anywhere/anywhereApi';
import type { MachineFacts } from '../botModel';
import { BotTaskDialog } from '../BotTaskDialog';
import type { BotTaskRow } from '../botTasksApi';

const FACTS: MachineFacts = { signedIn: true, canSignIn: true, manageUrl: null, relayAddon: 'yes', publicMcp: null, relay: null, shared: false };
const ONLINE_FACTS: MachineFacts = {
  ...FACTS,
  relay: { state: 'online', url: 'https://abc.mcp.overdeck.ai/mcp', hostname: 'abc.mcp.overdeck.ai' } as MachineFacts['relay'],
};

function signIn(overrides: Partial<McpSignIn> = {}): McpSignIn {
  return {
    familyId: 'fam-1',
    clientId: 'odc_0123',
    clientName: 'Cursor',
    level: 'message',
    scopes: ['read:state', 'read:conversations', 'tell'],
    createdAt: '2026-12-01T00:00:00Z',
    lastUsedAt: null,
    accessExpiresAt: null,
    refreshExpiresAt: '2027-01-01T00:00:00Z',
    headless: false,
    sharedAddress: false,
    ...overrides,
  };
}

const TASK: BotTaskRow = {
  id: 'task-1',
  bot: { clientId: 'odc_0123', name: 'Grok Bot' },
  sender: { kind: 'operator', id: null, label: 'the operator' },
  status: 'queued',
  text: 'Post this',
  files: [],
  createdAt: '2026-12-09T00:00:00Z',
  expiresAt: '2026-12-16T00:00:00Z',
  claimedAt: null,
  reportedAt: null,
  report: null,
  delivery: { state: 'none', error: null },
};

function renderDialog(overrides: { signIn?: McpSignIn; facts?: MachineFacts } = {}) {
  const onSent = vi.fn();
  const onClose = vi.fn();
  render(<BotTaskDialog signIn={overrides.signIn ?? signIn()} facts={overrides.facts ?? ONLINE_FACTS} onClose={onClose} onSent={onSent} />);
  return { onSent, onClose };
}

beforeEach(() => {
  api.sendBotTask.mockReset();
});

describe('BotTaskDialog', () => {
  it('names the bot by its product in the title', () => {
    renderDialog();
    expect(screen.getByRole('dialog', { name: 'Send a task to Grok Bot' })).toBeTruthy();
  });

  it('disables Send while the task is empty', async () => {
    renderDialog();
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Task'), '   ');
    expect(send.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    expect(send.disabled).toBe(false);
  });

  it('refuses a relative path by its line number and sends nothing', async () => {
    renderDialog();
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.type(screen.getByLabelText('Files'), '/tmp/a.mp4{enter}b.mp4');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByRole('alert').textContent).toBe('Line 2 is not a full path. Start it with /.');
    expect(api.sendBotTask).not.toHaveBeenCalled();
  });

  it('marks Files invalid with the path error and clears it once Files changes', async () => {
    renderDialog();
    const files = screen.getByLabelText('Files');
    expect(files.getAttribute('aria-invalid')).toBe('false');
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.type(files, 'b.mp4');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(files.getAttribute('aria-invalid')).toBe('true');
    const describedBy = files.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe('Line 1 is not a full path. Start it with /.');
    await userEvent.clear(files);
    await userEvent.type(files, '/b.mp4');
    expect(files.getAttribute('aria-invalid')).toBe('false');
    expect(files.getAttribute('aria-describedby')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cannot be dismissed or edited while a send is in flight, and can be after a refusal', async () => {
    let answer: (value: unknown) => void = () => {};
    api.sendBotTask.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { onClose } = renderDialog();
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    const fields = ['Task', 'Files', 'Expires after'].map((label) => screen.getByLabelText(label) as HTMLTextAreaElement | HTMLSelectElement);
    for (const field of fields) expect(field.disabled).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();

    answer({ status: 429, body: { error: 'inbox full', code: 'inbox-full' } });
    expect((await screen.findByRole('alert')).textContent).toBe('inbox full (inbox-full)');
    expect(cancel.disabled).toBe(false);
    for (const field of fields) expect(field.disabled).toBe(false);
    expect((screen.getByLabelText('Task') as HTMLTextAreaElement).value).toBe('Post this');
    await userEvent.click(cancel);
    expect(onClose).toHaveBeenCalled();
  });

  it('sends the task, its files and the chosen expiry as the client id', async () => {
    api.sendBotTask.mockResolvedValue({ status: 201, body: { task: TASK } });
    renderDialog();
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.type(screen.getByLabelText('Files'), '/home/u/v.mp4');
    await userEvent.selectOptions(screen.getByLabelText('Expires after'), '1 day');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendBotTask).toHaveBeenCalledTimes(1));
    expect(api.sendBotTask).toHaveBeenCalledWith({ bot: 'odc_0123', text: 'Post this', files: ['/home/u/v.mp4'], expiresInHours: 24 });
  });

  it('shows a refusal with its code and keeps the task text', async () => {
    api.sendBotTask.mockResolvedValue({
      status: 409,
      body: { error: 'files need a public address: turn on the relay add-on or Tailscale Funnel', code: 'no-public-address' },
    });
    const { onSent } = renderDialog();
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.type(screen.getByLabelText('Files'), '/home/u/v.mp4');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('files need a public address: turn on the relay add-on or Tailscale Funnel (no-public-address)');
    expect((screen.getByLabelText('Task') as HTMLTextAreaElement).value).toBe('Post this');
    expect(onSent).not.toHaveBeenCalled();
  });

  it('shows Could not reach the dashboard when the request throws', async () => {
    api.sendBotTask.mockRejectedValue(new TypeError('fetch failed'));
    renderDialog();
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not reach the dashboard');
  });

  it('calls onSent with the task on a 201', async () => {
    api.sendBotTask.mockResolvedValue({ status: 201, body: { task: TASK } });
    const { onSent } = renderDialog();
    await userEvent.type(screen.getByLabelText('Task'), 'Post this');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(TASK));
    expect(api.sendBotTask).toHaveBeenCalledWith({ bot: 'odc_0123', text: 'Post this', files: [], expiresInHours: 168 });
  });

  it('shows the public-address hint only without a public address', () => {
    renderDialog({ facts: FACTS });
    expect(screen.getByTestId('bot-task-address-hint').textContent).toBe('Files need a public address for this machine. A task without files does not.');
  });

  it('hides the public-address hint when the relay is online', () => {
    renderDialog();
    expect(screen.queryByTestId('bot-task-address-hint')).toBeNull();
  });

  it('shows the read-level hint for a bot with Read conversations access', () => {
    renderDialog({ signIn: signIn({ level: 'read' }) });
    expect(screen.getByTestId('bot-task-level-hint').textContent).toContain('needs Read and send messages to claim and report it');
  });

  it('hides the read-level hint for a bot that can send messages', () => {
    renderDialog();
    expect(screen.queryByTestId('bot-task-level-hint')).toBeNull();
  });
});
