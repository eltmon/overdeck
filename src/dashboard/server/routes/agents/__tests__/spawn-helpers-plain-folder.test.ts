/** PAN-8091: the start in the dashboard gets the refusal of a folder without Git as its error. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { seedSharedPrefix } from '../../../../../../tests/helpers/shared-prefix.js';
import { projectForStart } from '../spawn-helpers.js';

let root: string;
let unregister: () => void;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'spawn-plain-')));
  unregister = seedSharedPrefix({ notes: { name: 'Notes', path: root, issue_prefix: 'NOTE' } });
});
afterEach(() => {
  unregister();
  rmSync(root, { recursive: true, force: true });
});

it('refuses until the folder is a repository', () => {
  expect(projectForStart('NOTE-4')).toEqual({
    error: 'Notes is a folder without Git. Planning and conversations work here. Building needs a Git repository.',
  });
  mkdirSync(join(root, '.git'));
  expect(projectForStart('NOTE-4')).toMatchObject({ projectPath: root });
});
