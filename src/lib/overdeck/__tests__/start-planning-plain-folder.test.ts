/**
 * PAN-8091: start-planning for a ticket of a folder without Git. It is refused with the text of
 * `plainFolderBuildRefusal` when a work agent or another machine would follow, before anything is recorded.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({ activity: vi.fn() }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: mocks.activity, emitActivityTts: mocks.activity }));

import { startPlanningForIssue } from '../planning-sessions.js';
import { plainFolderBuildRefusal } from '../../projects/plain-folder.js';
import { seedSharedPrefix } from '../../../../tests/helpers/shared-prefix.js';

let root: string;
let unregister: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'start-planning-plain-')));
  mkdirSync(join(root, 'notes'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  unregister = seedSharedPrefix({ notes: { name: 'Notes', path: join(root, 'notes'), issue_prefix: 'NOTE' } });
});
afterEach(() => {
  unregister();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function plan(body: Record<string, unknown>) {
  const deps = {
    lifecycle: { transitionTo: vi.fn(), addLabel: vi.fn() },
    eventStore: { append: vi.fn() },
    linear: { getIssue: vi.fn() },
    github: { getIssue: vi.fn(), getComments: vi.fn() },
    rally: { getIssue: vi.fn(), getChildIssues: vi.fn() },
  };
  const response = await Effect.runPromise(startPlanningForIssue({ id: 'NOTE-3', body, ...deps, startedBy: 'test' }));
  const payload = response.body as unknown as { body: Uint8Array };
  // Nothing is written on any path here: the accepted one stops at the effort check below.
  expect(deps.eventStore.append).not.toHaveBeenCalled();
  expect(deps.lifecycle.transitionTo).not.toHaveBeenCalled();
  expect(deps.lifecycle.addLabel).not.toHaveBeenCalled();
  expect(mocks.activity).not.toHaveBeenCalled();
  expect(existsSync(join(root, 'home', 'agents'))).toBe(false);
  expect(readdirSync(join(root, 'notes')).filter((name) => name !== '.git')).toEqual([]);
  return { status: response.status, error: (JSON.parse(new TextDecoder().decode(payload.body)) as { error: string }).error };
}

describe('start-planning in a folder without Git', () => {
  it.each([[{ autoStart: true }], [{ workspaceLocation: 'remote' }]])('answers 409 with the refusal for %o', async (body) => {
    const refusal = plainFolderBuildRefusal('NOTE-3');
    expect(refusal).toMatch(/Building needs a Git repository\.$/);
    expect(await plan(body)).toEqual({ status: 409, error: refusal });
  });

  // The effort is checked right after the refusal, so its 400 proves that the ticket passed.
  it.each([[{}], [{ autoStart: false, workspaceLocation: 'local' }]])('accepts %o', async (body) => {
    expect(await plan({ ...body, effort: 'bogus' })).toMatchObject({ status: 400, error: expect.stringContaining('Invalid effort') });
  });

  it('accepts autoStart once the folder is a repository', async () => {
    mkdirSync(join(root, 'notes', '.git'));
    expect(await plan({ autoStart: true, effort: 'bogus' })).toMatchObject({ status: 400 });
  });
});
