/**
 * PAN-6230 FR-2 (W22): a page load that names a former project key redirects
 * to the current key; current keys and display names are served as before.
 */
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

const PROJECTS = {
  overdeck: { name: 'overdeck', path: '/p/overdeck', former_keys: ['old-key'] },
  krux: { name: 'Krux App', path: '/p/krux' },
};

vi.mock('../../../lib/projects.js', () => ({
  loadProjectsConfig: () => Effect.succeed({ projects: PROJECTS }),
}));

import { formerProjectKeyRedirect, formerProjectKeyRedirectResponse } from '../former-project-key-redirect.js';

describe('formerProjectKeyRedirect (pure)', () => {
  it('redirects a command-deck project or issue route from a former key to the current key', () => {
    expect(formerProjectKeyRedirect('/command-deck/old-key', '', PROJECTS)).toBe('/command-deck/overdeck');
    expect(formerProjectKeyRedirect('/command-deck/old-key/PAN-1', '?tab=diff', PROJECTS)).toBe('/command-deck/overdeck/PAN-1?tab=diff');
    expect(formerProjectKeyRedirect('/command-deck/old%2Dkey', '', PROJECTS)).toBe('/command-deck/overdeck');
  });

  it('rewrites the project query of /workspaces/new', () => {
    expect(formerProjectKeyRedirect('/workspaces/new', '?project=old-key', PROJECTS)).toBe('/workspaces/new?project=overdeck');
    expect(formerProjectKeyRedirect('/workspaces/new', '?project=krux', PROJECTS)).toBeNull();
    expect(formerProjectKeyRedirect('/workspaces/new', '', PROJECTS)).toBeNull();
  });

  it('returns null for a current key, a display name, an unknown segment or another path', () => {
    expect(formerProjectKeyRedirect('/command-deck/overdeck', '', PROJECTS)).toBeNull();
    expect(formerProjectKeyRedirect('/command-deck/Krux%20App', '', PROJECTS)).toBeNull();
    expect(formerProjectKeyRedirect('/command-deck/nobody', '', PROJECTS)).toBeNull();
    expect(formerProjectKeyRedirect('/board', '', PROJECTS)).toBeNull();
    expect(formerProjectKeyRedirect('/command-deck/%E0%A4%A', '', PROJECTS)).toBeNull();
  });
});

describe('formerProjectKeyRedirectResponse', () => {
  it('answers GET /command-deck/old-key/PAN-1 with a 302 to /command-deck/overdeck/PAN-1', async () => {
    const response = await Effect.runPromise(formerProjectKeyRedirectResponse('/command-deck/old-key/PAN-1', ''));
    expect(response?.status).toBe(302);
    expect(response?.headers['location']).toBe('/command-deck/overdeck/PAN-1');
  });

  it('answers /workspaces/new?project=old-key with a 302 to the current key', async () => {
    const response = await Effect.runPromise(formerProjectKeyRedirectResponse('/workspaces/new', '?project=old-key'));
    expect(response?.status).toBe(302);
    expect(response?.headers['location']).toBe('/workspaces/new?project=overdeck');
  });

  it('returns null (the SPA shell is served) for a current key', async () => {
    expect(await Effect.runPromise(formerProjectKeyRedirectResponse('/command-deck/overdeck/PAN-1', ''))).toBeNull();
  });
});
