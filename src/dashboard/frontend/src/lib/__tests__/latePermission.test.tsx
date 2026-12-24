/**
 * PAN-7057 — allowing a prompt that waited over an hour asks once more, through
 * the app's own dialog, whichever surface the answer came from.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { respondToChannelPermission } from '../../App/api';
import { DialogProvider } from '../../components/DialogProvider';
import { postPendingAnswer } from '../pendingInputAnswer';
import { respondToTerminalPermission } from '../terminalPermissionAnswer';

const SINCE = '2026-12-21T14:56:09.000Z';
const sent: Array<{ url: string; body: Record<string, unknown> }> = [];

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push({ url, body });
    const allows = body['choice'] !== 'deny' && body['behavior'] !== 'deny';
    return allows && body['confirmedSince'] !== SINCE
      ? Response.json({ error: 'This prompt has waited 22 h.', code: 'late-approval-unconfirmed', since: SINCE, ageMs: 22 * 3_600_000 }, { status: 409 })
      : Response.json({ ok: true });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const ANSWERS: Array<[string, () => Promise<unknown>]> = [
  ['the conversation card', () => respondToTerminalPermission('conv', 'sig', 'allow-once')],
  ['an agent request', () => respondToChannelPermission('agent-1', 'req-1', 'allow')],
  ['a Codex approval', () => postPendingAnswer({ url: '/api/conversations/cx/codex-approval', body: { optionNumber: 1 } }, 'Failed')],
];

describe.each(ANSWERS)('a late approval from %s', (_name, answer) => {
  it('is sent again only after "Allow anyway", with the refusal\'s start time', async () => {
    render(<DialogProvider>{null}</DialogProvider>);
    const done = answer();
    expect((await screen.findByRole('alertdialog')).textContent).toContain('This prompt has waited 22 h');
    expect(screen.getByRole('alertdialog').textContent).toContain('workspace may have changed');
    expect(sent).toHaveLength(1);
    // Enter lands on the safe choice. The dialog opens outside act, so its focus effect can run after findByRole.
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Keep waiting'));
    fireEvent.click(screen.getByRole('button', { name: 'Allow anyway' }));
    await done;
    expect(sent.map((call) => call.body['confirmedSince'])).toEqual([undefined, SINCE]);
  });

  it('sends nothing more after "Keep waiting"', async () => {
    render(<DialogProvider>{null}</DialogProvider>);
    const done = answer().catch((error: Error) => error.message);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep waiting' }));
    expect(await done).toContain('still waiting');
    expect(sent).toHaveLength(1);
  });
});

it('never asks about a denial', async () => {
  render(<DialogProvider>{null}</DialogProvider>);
  await expect(respondToTerminalPermission('conv', 'sig', 'deny')).resolves.toMatchObject({ ok: true });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('reports the server\'s words where no dialog exists', async () => {
  await expect(respondToChannelPermission('agent-1', 'req-1', 'allow')).rejects.toThrow('This prompt has waited 22 h.');
});
