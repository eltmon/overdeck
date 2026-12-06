/**
 * PAN-6034 WI-20 (FR-13): Home shows Send mode only for a harness whose new
 * conversations can schedule. The model picker is stubbed so a test can pick
 * the harness; the editor is stubbed as in HomeComposer.test.tsx.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeComposer } from '../HomeComposer';
import { applyDefaultConversationModel } from '../../chat/defaultConversationModel';

vi.mock('../../chat/ComposerPromptEditor', () => ({
  ComposerPromptEditor: () => <textarea data-testid="home-composer-input" />,
}));

vi.mock('../../chat/ModelPicker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../chat/ModelPicker')>()),
  ModelPicker: ({ onHarnessChange }: { onHarnessChange: (harness: string) => void }) => (
    <>
      <button type="button" onClick={() => onHarnessChange('codex')}>use codex</button>
      <button type="button" onClick={() => onHarnessChange('claude-code')}>use claude</button>
    </>
  ),
}));

vi.mock('../../chat/FallbackModelNotice', () => ({ FallbackModelNotice: () => null }));

vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({ count: 0, byRole: {}, rows: [] }),
}));

function renderHome() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><HomeComposer mode="advanced" /></QueryClientProvider>);
}

beforeEach(() => {
  applyDefaultConversationModel('claude-opus-4-6');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/registered-projects') return Response.json([]);
    return Response.json({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HomeComposer Send mode by harness (PAN-6034)', () => {
  it('shows Send mode for Claude Code and hides it for Codex, resetting the mode', () => {
    renderHome();
    fireEvent.click(screen.getByRole('button', { name: /^Send: normally/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /when the limit resets/ }));
    expect(screen.getByRole('button', { name: /^Send: when the limit resets/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'use codex' }));
    expect(screen.queryByRole('button', { name: /^Send:/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'use claude' }));
    expect(screen.getByRole('button', { name: /^Send: normally/ })).toBeInTheDocument();
  });
});
