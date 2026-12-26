/** PAN-7253: with a spawn helper the Docker polls start there, and a failure still differs from "no containers". */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { runDockerCommand, type DockerCommandResult } from '../docker-stats.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../host-tools.js';
import { startSpawnHelper, stopSpawnHelper } from '../spawn-helper/client.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-7253-docker-'));
  const docker = join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\ncase "$1" in ps) echo "{}";; hang) exec sleep 30;; *) echo "daemon is not running" >&2; exit 1;; esac\n');
  chmodSync(docker, 0o755);
  setHostToolFinderForTests(() => docker);
  startSpawnHelper();
});
afterEach(() => {
  stopSpawnHelper();
  resetHostToolsForTests();
  rmSync(dir, { recursive: true, force: true });
});

it.each<[string, string[], DockerCommandResult]>([
  ['a listing', ['ps'], { ok: true, stdout: '{}\n' }],
  ['a daemon that does not run', ['stats'], { ok: false }],
  ['a daemon that does not answer', ['hang'], { ok: false }],
])('gives %s', async (_name, args, expected) => {
  // No Effect spawner is provided: the helper must be the one that starts it.
  expect(await Effect.runPromise(runDockerCommand(args, 300) as Effect.Effect<DockerCommandResult>)).toEqual(expected);
});
