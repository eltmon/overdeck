import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsSection } from '../AccountsSection';
import { account, provider, win } from './fixtures';

// PAN-6058 WI-18: the guided native swap.

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }) }));
const terminal = vi.hoisted(() => ({ popoutTerminal: vi.fn() }));
vi.mock('../../TerminalPanel', () => terminal);

const calls: string[] = [];
let finishAnswer: unknown = { changed: false, stillOnOld: [] };

beforeEach(() => {
  calls.length = 0;
  terminal.popoutTerminal.mockImplementation(() => { calls.push('popout'); });
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    if (path === '/api/plan-usage/accounts/native-swap') {
      calls.push(`swap:${body['phase']}`);
      return Response.json(body['phase'] === 'begin' ? { ok: true } : finishAnswer);
    }
    calls.push(`sign-in:${body['target']}`);
    return Response.json({ sessionName: 'reauth-1' });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const CODEX = provider('codex', [account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 10 })] })]);

async function openAndSignIn() {
  render(<AccountsSection provider={CODEX} unit="used" />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with another account…' }));
  expect(screen.getByRole('dialog', { name: 'Sign in with another Codex account?' }).textContent).toContain('never edits credential files');
  fireEvent.click(screen.getByRole('button', { name: 'Open sign-in' }));
  await screen.findByText('Finish signing in, then press Done.');
}

describe('NativeSwapDialog (PAN-6058)', () => {
  it('begins the swap, then opens the native sign-in terminal, in that order', async () => {
    await openAndSignIn();
    expect(calls).toEqual(['swap:begin', 'sign-in:native', 'popout']);
    expect(terminal.popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Sign in to Codex');
  });

  it('stays open and says so when the login did not change', async () => {
    finishAnswer = { changed: false, stillOnOld: [] };
    await openAndSignIn();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Still signed in as the same account.')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Sign in with another Codex account?' })).toBeTruthy();
  });

  it('closes and hands the conversations on the old login to the switch notice', async () => {
    finishAnswer = { changed: true, stillOnOld: [{ name: 'conv-a', title: 'A', busy: false }] };
    await openAndSignIn();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sign in with another Codex account?' })).toBeNull());
    expect(screen.getByTestId('plan-usage-switch-notice').textContent).toContain('1 Codex conversation is still on the previous sign-in.');
  });
});
