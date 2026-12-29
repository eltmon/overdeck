/** The whole settings page against a dashboard that answers what its places need (PAN-7826). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { vi } from 'vitest';

import { TooltipProvider } from '../../shared/Tooltip';
import { DialogProvider } from '../../DialogProvider';
import { SettingsPage } from '../SettingsPage';

const SETTINGS = {
  models: { providers: { anthropic: true, google: true }, provider_harnesses: {}, provider_default_harnesses: {}, overrides: {} },
  api_keys: {},
  tracker_keys: {},
  experimental: {},
  conversations: {},
  workhorses: {},
  roles: {},
};

const ANSWERS: Record<string, unknown> = {
  '/api/settings': SETTINGS,
  '/api/voice/settings': {},
  '/api/settings/antigravity-auth': {
    installed: true, signedIn: true, setting: 'auto', method: 'google-sign-in', ready: true, error: null, keyringUnavailable: null, autoFallback: null,
  },
  '/api/anywhere/integrations': {
    directory: { signedIn: true, state: 'online' }, environmentId: 'env', installs: [], installsError: null, requests: [],
    delegation: { linear: false }, jiraSignIn: 'available', jiraBindings: { defaultSite: null, sites: [] },
  },
};

/** Answer the given paths too, or instead. Every other path is a 503, which each panel shows as its own error. */
export function stubSettingsDashboard(answers: Record<string, unknown> = {}): void {
  const all = { ...ANSWERS, ...answers };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, '').split('?')[0]!;
    return path in all ? Response.json(all[path]) : Response.json({ error: 'not in this test' }, { status: 503 });
  }));
}

export function renderSettingsPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <DialogProvider>
          <SettingsPage />
        </DialogProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}
