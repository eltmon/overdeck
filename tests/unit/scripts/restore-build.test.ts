/** PAN-8266: the step that unpacks the shared CI build, run as GitHub runs it. */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const action = parse(readFileSync(join(import.meta.dirname, '..', '..', '..', '.github/actions/restore-build/action.yml'), 'utf8')) as {
  runs: { steps: Array<{ run?: string }> };
};
const script = action.runs.steps.find((step) => step.run)!.run!;

describe('restore-build', () => {
  let work: string;
  const archive = () => join(work, 'build-output', 'build-output.tar.zst');

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'restore-build-'));
    for (const dir of ['bin', 'build-output', 'src/dist', 'checkout']) mkdirSync(join(work, dir), { recursive: true });
    // Stands in for tar: it writes down its arguments and the first bytes of the archive it gets.
    const realTar = spawnSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(work, 'bin', 'tar'), `#!/bin/bash\necho "$*" > "${work}/tar-args"\nfor arg; do if [ -f "$arg" ]; then head -c 4 "$arg" | od -An -tx1 > "${work}/tar-magic"; fi; done\nexec "${realTar}" "$@"\n`);
    chmodSync(join(work, 'bin', 'tar'), 0o755);
  });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  const run = () => {
    const githubEnv = join(work, 'github-env');
    writeFileSync(githubEnv, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: join(work, 'checkout'), encoding: 'utf8',
      env: { PATH: `${join(work, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: work, GITHUB_ENV: githubEnv },
    });
    return { code: result.status, output: result.stdout + result.stderr, fault: readFileSync(githubEnv, 'utf8').trim() };
  };

  it('unpacks the build from a decompressed file, so tar starts no decompressor', () => {
    writeFileSync(join(work, 'src', 'dist', 'cli.js'), 'built');
    expect(spawnSync('tar', ['--zstd', '-cf', archive(), '-C', join(work, 'src'), 'dist']).status).toBe(0);

    const result = run();

    expect(result, result.output).toMatchObject({ code: 0, fault: '' });
    expect(readFileSync(join(work, 'checkout', 'dist', 'cli.js'), 'utf8')).toBe('built');
    expect(readFileSync(join(work, 'tar-args'), 'utf8')).not.toContain('zstd');
    // 28 b5 2f fd is the start of a zstd file.
    expect(readFileSync(join(work, 'tar-magic'), 'utf8').trim()).not.toBe('28 b5 2f fd');
    expect(existsSync(join(work, 'build-output', 'build-output.tar'))).toBe(false);
  });

  it('fails and names the unpack step when the archive is damaged', () => {
    writeFileSync(archive(), 'not a zstd file');

    const result = run();

    expect(result.code, result.output).toBe(1);
    expect(result.fault).toBe('SETUP_FAULT=unpack');
  });
});
