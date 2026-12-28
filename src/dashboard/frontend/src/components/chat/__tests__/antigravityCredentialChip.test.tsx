/**
 * PAN-6468 WI-11 (D12): the Antigravity composer chip formatter, and AntigravityModelPicker's
 * fetch-and-render of the launch credential.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityModelPicker, antigravityChipDetail, type AntigravityLaunchCredential } from '../antigravityCredentialChip';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('antigravityChipDetail (PAN-6468 D12, ac1)', () => {
  it('is null for null', () => {
    expect(antigravityChipDetail(null)).toBeNull();
  });

  it('returns the Google sign-in text and title, warning false', () => {
    const credential: AntigravityLaunchCredential = { method: 'google-sign-in', fallback: null, resolvedAt: '2026-01-01T00:00:00.000Z' };
    expect(antigravityChipDetail(credential)).toEqual({
      text: 'Google sign-in',
      title: "This conversation runs on agy's Google sign-in (Google AI plan quota).",
      warning: false,
    });
  });

  it('returns the API key text and title without a fallback, warning false', () => {
    const credential: AntigravityLaunchCredential = { method: 'gemini-api-key', fallback: null, resolvedAt: '2026-01-01T00:00:00.000Z' };
    expect(antigravityChipDetail(credential)).toEqual({
      text: 'API key',
      title: 'This conversation uses the Gemini API key, billed per token (Settings → Providers → Google → Antigravity credential).',
      warning: false,
    });
  });

  it('returns the Agent Platform text and title without a fallback, warning false', () => {
    const credential: AntigravityLaunchCredential = { method: 'agent-platform', fallback: null, resolvedAt: '2026-01-01T00:00:00.000Z' };
    expect(antigravityChipDetail(credential)).toEqual({
      text: 'Agent Platform',
      title: 'This conversation uses Agent Platform credentials.',
      warning: false,
    });
  });

  it('returns the not-signed-in automatic-mode title, warning false, same text', () => {
    const credential: AntigravityLaunchCredential = { method: 'gemini-api-key', fallback: { reason: 'not-signed-in' }, resolvedAt: '2026-01-01T00:00:00.000Z' };
    expect(antigravityChipDetail(credential)).toEqual({
      text: 'API key',
      title: 'Automatic mode: agy was not signed in with Google when this conversation launched, so it uses the Gemini API key, billed per token.',
      warning: false,
    });
  });

  it('returns the not-signed-in automatic-mode title naming Agent Platform', () => {
    const credential: AntigravityLaunchCredential = { method: 'agent-platform', fallback: { reason: 'not-signed-in' }, resolvedAt: '2026-01-01T00:00:00.000Z' };
    expect(antigravityChipDetail(credential)).toEqual({
      text: 'Agent Platform',
      title: 'Automatic mode: agy was not signed in with Google when this conversation launched, so it uses Agent Platform, billed per token.',
      warning: false,
    });
  });

  it('returns the keyring-unavailable automatic-mode title, warning true', () => {
    const credential: AntigravityLaunchCredential = { method: 'gemini-api-key', fallback: { reason: 'keyring-unavailable' }, resolvedAt: '2026-01-01T00:00:00.000Z' };
    expect(antigravityChipDetail(credential)).toEqual({
      text: 'API key',
      title: 'Automatic mode: agy could not reach the system keyring when this conversation launched, so it uses the Gemini API key, billed per token. '
        + 'It returns to Google sign-in after a relaunch once agy can read its sign-in again.',
      warning: true,
    });
  });
});

describe('AntigravityModelPicker (PAN-6468 D12, ac4)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  beforeEach(() => {
    // The full ModelPicker catalog fetch set: a real "Antigravity" row for gemini-4-neon,
    // so antigravityRowMissing (PAN-6468 D4) stays false and the launch-credential chip shows.
    fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/agents/conv-1/antigravity-credential') {
        return json({ method: 'google-sign-in', fallback: null, resolvedAt: '2026-01-01T00:00:00.000Z' });
      }
      if (url === '/api/settings/available-models') {
        return json({
          google: [
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon (1M context)', costPer1MTokens: 9 },
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon (1M context) — Antigravity', baseName: 'Gemini 4 Neon (1M context)', costPer1MTokens: 9, harness: 'antigravity' },
          ],
        });
      }
      if (url === '/api/settings/openrouter/models') return json({ models: [], favorites: [] });
      if (url === '/api/settings') return json({ models: { provider_harnesses: {}, provider_default_harnesses: {} } });
      if (url.startsWith('/api/settings/harness-policy')) return json({ decisions: {} });
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('renders the Antigravity chip with the fetched google-sign-in method', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AntigravityModelPicker
          value="gemini-4-neon"
          onChange={() => undefined}
          harness="antigravity"
          agentKey="conv-1"
          sessionAlive={true}
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Antigravity · Google sign-in')).toBeInTheDocument();
  });
});
