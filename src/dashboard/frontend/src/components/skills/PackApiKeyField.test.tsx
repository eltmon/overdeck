/** PAN-7837: the masked key field of a pack's row and of the add dialog. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { SECRET_MASK } from '@overdeck/contracts';
import { PackApiKeyField } from './PackApiKeyField';

const LABEL = 'Stitch API key';
const apiKey = (saved: boolean) => ({ label: LABEL, getKeyUrl: 'https://stitch.withgoogle.com', saved });
let calls: Array<{ url: string; method: string; body: unknown }>;
let answer: { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  answer = { status: 200, body: { id: 'stitch', apiKey: apiKey(true) } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: String(init?.method), body: JSON.parse(String(init?.body)) });
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  }));
});

afterEach(() => vi.unstubAllGlobals());

function renderField(saved: boolean) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <PackApiKeyField packId="stitch" apiKey={apiKey(saved)} />
    </QueryClientProvider>,
  );
  return { input: screen.getByLabelText(LABEL) as HTMLInputElement, invalidate };
}

describe('PackApiKeyField', () => {
  it('saves a typed key and then shows only the mask', async () => {
    const { input, invalidate } = renderField(false);
    expect(input.type).toBe('password');
    expect(screen.getByRole('status').textContent).toBe('Key needed');
    expect((screen.getByRole('button', { name: 'Save key' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: ' new-key ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Key saved'));
    expect(calls).toEqual([{ url: '/api/skills/packs/key', method: 'PUT', body: { id: 'stitch', key: 'new-key' } }]);
    expect(input.value).toBe(SECRET_MASK);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['skill-overrides'] });
  });

  it('replaces a saved key: the first edit removes the mask', async () => {
    const { input } = renderField(true);
    expect(input.value).toBe(SECRET_MASK);
    fireEvent.change(input, { target: { value: `${SECRET_MASK}n` } });
    expect(input.value).toBe('n');
    fireEvent.change(input, { target: { value: 'next-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({ id: 'stitch', key: 'next-key' });
  });

  it('deletes a saved key when the field is emptied', async () => {
    answer = { status: 200, body: { id: 'stitch', apiKey: apiKey(false) } };
    const { input } = renderField(true);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete key' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Key needed'));
    expect(calls[0]!.body).toEqual({ id: 'stitch', key: '' });
  });

  it('shows the error of a refused key and keeps the typed text', async () => {
    answer = { status: 400, body: { error: 'the key must be one word', code: 'bad-key' } };
    const { input } = renderField(false);
    fireEvent.change(input, { target: { value: 'two words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect((await screen.findByRole('alert')).textContent).toBe('the key must be one word');
    expect(input.value).toBe('two words');
  });
});
