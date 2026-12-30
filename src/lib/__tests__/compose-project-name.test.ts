import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeProjectName } from '../compose-project-name.js';

let dir: string;

/** A `docker` that writes its arguments down, one on each line, and runs `script`. */
function fakeDocker(script: string): void {
  writeFileSync(join(dir, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\n${script}\n`);
  chmodSync(join(dir, 'docker'), 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'compose-name-'));
  vi.stubEnv('PATH', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('composeProjectName (PAN-8130)', () => {
  it('reads the name from the configuration, and gives docker the path as one argument', async () => {
    fakeDocker(`echo '{"name":"overdeck-feature-1","services":{}}'`);
    await expect(composeProjectName('/w/a "b" $(c)/docker-compose.yml')).resolves.toBe('overdeck-feature-1');
    expect(readFileSync(join(dir, 'args'), 'utf8').split('\n').slice(0, -1)).toEqual(['compose', '-f', '/w/a "b" $(c)/docker-compose.yml', 'config', '--format', 'json']);
  });

  it.each([
    ['docker fails', 'echo "no such file" >&2; exit 14'],
    ['the answer is no JSON', 'echo oops'],
    ['the answer has no name', `echo '{"services":{}}'`],
    ['the answer is null', 'echo null'],
  ])('is empty when %s', async (_case, script) => {
    fakeDocker(script);
    await expect(composeProjectName('/w/docker-compose.yml')).resolves.toBe('');
  });

  it('is empty without docker', async () => {
    await expect(composeProjectName('/w/docker-compose.yml')).resolves.toBe('');
  });
});
