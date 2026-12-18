import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts', 'anywhere', 'phone-sim-step.sh');

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A temp PHONE_SIM_DIR plus fake `ssh`/`scp` on PATH. The fake `ssh` logs its full argv to
 * `ssh-argv.log`, prints two canned `[overdeck]` phone lines, and — only when
 * `appendMachineLog` is given — appends one `[anywhere]` line and one unrelated line to
 * `machine.log`, simulating a concurrent write while the (fake) SSH call is in flight. The fake
 * `scp` just creates its destination file.
 */
function makeHarness(options: { appendMachineLog?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'phone-sim-step-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const dir = join(root, 'phone-sim');
  mkdirSync(bin, { recursive: true });
  mkdirSync(dir, { recursive: true });

  const argvLog = join(root, 'ssh-argv.log');
  const machineLog = join(dir, 'machine.log');

  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
echo "$@" >> ${JSON.stringify(argvLog)}
echo '[overdeck] phone line one'
echo '[overdeck] phone line two'
${options.appendMachineLog ? `printf '%s\\n' '[anywhere] rtc offer from x' 'an unrelated line' >> ${JSON.stringify(machineLog)}` : ''}
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'scp'),
    `#!/bin/sh
for last; do :; done
touch "$last"
exit 0
`,
    { mode: 0o755 },
  );

  return { root, bin, dir, argvLog, machineLog };
}

function runStep(harness: ReturnType<typeof makeHarness>, args: string[]) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${harness.bin}:${process.env.PATH ?? ''}`,
      HOME: process.env.HOME,
      PHONE_SIM_RIG: 'me@rig',
      PHONE_SIM_DIR: harness.dir,
      PHONE_SIM_WAIT: '0',
    },
  });
}

describe('phone-sim-step.sh', () => {
  it('records only the machine lines that appeared during the step', () => {
    const harness = makeHarness({ appendMachineLog: true });
    writeFileSync(harness.machineLog, 'pre-existing line 1\npre-existing line 2\n');

    const result = runStep(harness, ['open', 'none']);
    expect(result.status).toBe(0);

    const stepsMd = readFileSync(join(harness.dir, 'steps.md'), 'utf8');
    expect(stepsMd).toContain('[anywhere] rtc offer from x');
    expect(stepsMd).not.toContain('an unrelated line');
    expect(stepsMd).not.toContain('pre-existing line');
  });

  it('numbers screenshots in order', () => {
    const harness = makeHarness();
    expect(runStep(harness, ['open', 'none']).status).toBe(0);
    expect(runStep(harness, ['close', 'none']).status).toBe(0);

    const names = readdirSync(join(harness.dir, 'steps')).sort();
    expect(names).toEqual(['01-open.png', '02-close.png']);
  });

  it('runs an idb ui action against this Simulator', () => {
    const harness = makeHarness();
    const result = runStep(harness, ['open', 'ui', 'tap', '70', '130']);
    expect(result.status).toBe(0);

    const argv = readFileSync(harness.argvLog, 'utf8');
    expect(argv).toContain('idb ui tap 70 130 --udid');
  });

  it('refuses a bad step name', () => {
    const harness = makeHarness();
    const result = runStep(harness, ['../x', 'none']);
    expect(result.status).toBe(2);
    expect(existsSync(join(harness.dir, 'steps.md'))).toBe(false);
  });
});
