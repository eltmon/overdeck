/** PAN-6990 WI-1: conversationProjectRef is the one resolver for the list group,
 * the header project line (describeConversationProject) and the pane chip
 * (isUnscopedConversation) — all three must agree on every row. */
import { describe, expect, it } from 'vitest';

import {
  conversationProjectRef,
  describeConversationProject,
  isUnscopedConversation,
  NO_PROJECT_KEY,
  type FleetProjectIndex,
  type RegisteredProjectLite,
} from '../projectsData';

const PROJECTS: RegisteredProjectLite[] = [
  { key: 'alpha', name: 'Alpha', path: '/home/u/Projects/alpha' },
  { key: 'beta', name: '', path: '/home/u/Projects/beta' },
];

const FLEET_COMBINE_ON: FleetProjectIndex = { combine: true, localKeyByOrigin: new Map([['github.com/acme/alpha', 'alpha']]) };
const FLEET_COMBINE_OFF: FleetProjectIndex = { combine: false, localKeyByOrigin: new Map() };

type Conv = { cwd?: string | null; projectKey?: string | null; origin?: string | null; gitOrigin?: string | null; parentConversationId?: number | null };

/** Asserts the three functions agree on the same row, and returns the ref. */
function checkAgree(conv: Conv, fleet: FleetProjectIndex) {
  const ref = conversationProjectRef(conv, PROJECTS, fleet);
  const described = describeConversationProject(conv, PROJECTS, fleet);
  expect(described?.key ?? NO_PROJECT_KEY).toBe(ref.key);
  if (described) expect(described.name).toBe(ref.label);
  expect(isUnscopedConversation(conv, PROJECTS, fleet)).toBe(ref.key === NO_PROJECT_KEY);
  return ref;
}

describe('conversationProjectRef (PAN-6990 FR-1, FR-2)', () => {
  it('(a) an explicit registered projectKey wins over cwd', () => {
    const ref = checkAgree({ projectKey: 'alpha', cwd: '/elsewhere' }, FLEET_COMBINE_ON);
    expect(ref.key).toBe('alpha');
  });

  it('(b) a null projectKey falls back to a cwd under a project root', () => {
    const ref = checkAgree({ projectKey: null, cwd: '/home/u/Projects/alpha/src' }, FLEET_COMBINE_ON);
    expect(ref.key).toBe('alpha');
  });

  it('(c) a cwd outside every project root is No project', () => {
    const ref = checkAgree({ projectKey: null, cwd: '/home/u/Projects' }, FLEET_COMBINE_ON);
    expect(ref.key).toBe(NO_PROJECT_KEY);
  });

  it('(d) a linked row maps by gitOrigin when Combine is on, else falls back to its own unregistered key', () => {
    const conv: Conv = { origin: 'linked', projectKey: 'remote-key', gitOrigin: 'GitHub.com/Acme/Alpha', cwd: '/Users/x/alpha' };
    expect(checkAgree(conv, FLEET_COMBINE_ON).key).toBe('alpha');
    expect(checkAgree(conv, FLEET_COMBINE_OFF).key).toBe(NO_PROJECT_KEY);
  });

  it('(e) an empty project name labels as the project key', () => {
    const ref = checkAgree({ projectKey: 'beta' }, FLEET_COMBINE_ON);
    expect(ref.key).toBe('beta');
    expect(ref.label).toBe('beta');
  });

  it('(f) a successor resolves by its own projectKey/cwd, never its parent\'s', () => {
    const inside = checkAgree({ projectKey: null, cwd: '/home/u/Projects/alpha/sub', parentConversationId: 1 }, FLEET_COMBINE_ON);
    expect(inside.key).toBe('alpha');
    const outside = checkAgree({ projectKey: null, cwd: '/home/u/scratch', parentConversationId: 1 }, FLEET_COMBINE_ON);
    expect(outside.key).toBe(NO_PROJECT_KEY);
  });
});
