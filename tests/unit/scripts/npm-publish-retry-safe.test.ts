import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-5595: npm-publish-retry-safe.sh skips a publish when the version is
// already visible, treats an E409 "previously staged version" as staged
// rather than a failure, polls npm view for visibility, and times out with
// maintainer approval instructions when the version never becomes visible.
// PAN-6425: the poll also requires an HTTP HEAD of the listed dist.tarball
// URL to succeed (via a curl stub) before it treats the version as done.
const SCRIPT_SOURCE = new URL('../../../scripts/npm-publish-retry-safe.sh', import.meta.url);
const tempRoots: string[] = [];

const NPM_STUB = `#!/usr/bin/env bash
set -euo pipefail
root="\${STUB_ROOT:?}"
echo "$*" >> "$root/calls.log"

case "$1" in
  view)
    # PAN-6403: a package-level "npm view <name> name" (the --skip-unpublished check).
    if [ "\${3:-}" = name ]; then
      case "\${FAKE_NPM_PACKAGE:-exists}" in
        exists)
          echo "$2"
          exit 0
          ;;
        missing)
          echo 'npm error code E404' >&2
          echo "npm error 404 Not Found - GET https://registry.npmjs.org/$2 - Not found" >&2
          exit 1
          ;;
        error)
          echo 'npm error code E500' >&2
          echo 'npm error 500 Internal Server Error' >&2
          exit 1
          ;;
      esac
    fi
    pkg_at_version="$2"
    pkg_name="\${pkg_at_version%@*}"
    pkg_version="\${pkg_at_version##*@}"
    file_suffix="\${pkg_at_version//\\//_}"
    file_suffix="\${file_suffix//@/_}"
    counter_file="$root/view-count-\${file_suffix}"
    count=0
    if [ -f "$counter_file" ]; then
      count=$(cat "$counter_file")
    fi
    count=$((count + 1))
    echo "$count" > "$counter_file"
    # PAN-6593: a per-package override (FAKE_NPM_VISIBLE_FROM_VIEW_<suffix>,
    # suffix = the package name with every non-alphanumeric char replaced by
    # "_") falls back to the global FAKE_NPM_VISIBLE_FROM_VIEW.
    env_suffix="\${pkg_name//[^a-zA-Z0-9]/_}"
    from_var="FAKE_NPM_VISIBLE_FROM_VIEW_\${env_suffix}"
    until_var="FAKE_NPM_VISIBLE_UNTIL_VIEW_\${env_suffix}"
    threshold="\${!from_var:-\${FAKE_NPM_VISIBLE_FROM_VIEW:-0}}"
    until_count="\${!until_var:-\${FAKE_NPM_VISIBLE_UNTIL_VIEW:-0}}"
    if [ "$threshold" -gt 0 ] && [ "$count" -ge "$threshold" ] && { [ "$until_count" -le 0 ] || [ "$count" -le "$until_count" ]; }; then
      tarball_name="\${pkg_name##*/}"
      echo '{"version":"'"\${pkg_version}"'","dist.tarball":"https://registry.npmjs.org/'"\${pkg_name}"'/-/'"\${tarball_name}"'-'"\${pkg_version}"'.tgz"}'
    fi
    exit 0
    ;;
  publish)
    # PAN-6997: resolve the package name being published so a per-package
    # FAKE_NPM_PUBLISH_<suffix> override can be read (dir mode cd's into the
    # package first; tarball mode passes the tgz as "$2").
    pkg_name=""
    if [ -f ./package.json ]; then
      pkg_name=$(node -e 'const p=JSON.parse(require("fs").readFileSync("package.json"));console.log(p.name)' 2>/dev/null || true)
    elif [ -n "\${2:-}" ] && [[ "\${2}" == *.tgz ]]; then
      pkg_name=$(tar -xOzf "$2" package/package.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0));console.log(p.name)' 2>/dev/null || true)
    fi
    pkg_encoded="\${pkg_name//\\//%2f}"
    env_suffix="\${pkg_name//[^a-zA-Z0-9]/_}"
    mode_var="FAKE_NPM_PUBLISH_\${env_suffix}"
    mode="\${!mode_var:-\${FAKE_NPM_PUBLISH:-ok}}"
    case "$mode" in
      ok)
        echo "+ \${FAKE_NPM_VERSION}"
        exit 0
        ;;
      staged)
        echo 'npm error code E409' >&2
        echo 'npm error 409 Conflict - PUT https://registry.npmjs.org/@overdeck%2fcore - Cannot publish over previously staged version "0.90.0".' >&2
        exit 1
        ;;
      fail)
        echo 'npm error code E403' >&2
        echo 'npm error 403 Forbidden - PUT https://registry.npmjs.org/@overdeck%2fcore - You do not have permission to publish' >&2
        exit 1
        ;;
      eneedauth)
        echo 'npm error code ENEEDAUTH' >&2
        echo 'npm error need auth This command requires you to be logged in to https://registry.npmjs.org/' >&2
        echo 'npm error need auth You need to authorize this machine using \`npm adduser\`' >&2
        exit 1
        ;;
      e404)
        echo 'npm error code E404' >&2
        echo "npm error 404 Not Found - PUT https://registry.npmjs.org/\${pkg_encoded} - Not found" >&2
        exit 1
        ;;
    esac
    ;;
esac
`;

const CURL_STUB = `#!/usr/bin/env bash
set -euo pipefail
root="\${STUB_ROOT:?}"
echo "curl $*" >> "$root/calls.log"
counter_file="$root/curl-count"
count=0
if [ -f "$counter_file" ]; then
  count=$(cat "$counter_file")
fi
count=$((count + 1))
echo "$count" > "$counter_file"
threshold="\${FAKE_TARBALL_OK_FROM:-1}"
if [ "$threshold" -gt 0 ] && [ "$count" -ge "$threshold" ]; then
  exit 0
fi
echo 'curl: (22) The requested URL returned error: 404' >&2
exit 22
`;

// PAN-6593: a fake `date` so the deadline test can advance wall-clock time
// without sleeping. Only `date +%s` is faked; every other date(1) use (none
// in this script) falls through to the real binary.
const DATE_STUB = `#!/usr/bin/env bash
set -euo pipefail
root="\${STUB_ROOT:?}"
if [ "\${1:-}" = "+%s" ] && [ -n "\${FAKE_CLOCK_STEP:-}" ]; then
  counter_file="$root/clock-count"
  count=0
  if [ -f "$counter_file" ]; then
    count=$(cat "$counter_file")
  fi
  count=$((count + 1))
  echo "$count" > "$counter_file"
  echo $((1000000 + count * FAKE_CLOCK_STEP))
  exit 0
fi
exec /bin/date "$@"
`;

function runScript(
  cwd: string,
  args: string[],
  env: Record<string, string>,
): { ok: boolean; status: number; output: string } {
  try {
    const output = execFileSync('bash', [SCRIPT_SOURCE.pathname, ...args], {
      cwd,
      encoding: 'utf-8',
      env: { ...process.env, ...env },
    });
    return { ok: true, status: 0, output };
  } catch (error: any) {
    return {
      ok: false,
      status: typeof error.status === 'number' ? error.status : 1,
      output: [error.stdout ?? '', error.stderr ?? ''].join('\n'),
    };
  }
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'npm-publish-retry-safe-'));
  tempRoots.push(root);
  return root;
}

function installStubNpm(root: string): void {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'npm'), NPM_STUB);
  chmodSync(join(bin, 'npm'), 0o755);
  writeFileSync(join(bin, 'curl'), CURL_STUB);
  chmodSync(join(bin, 'curl'), 0o755);
}

function installFakeClock(root: string): void {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'date'), DATE_STUB);
  chmodSync(join(bin, 'date'), 0o755);
}

function buildPkgDir(root: string): string {
  const dir = join(root, 'pkg');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@overdeck/core', version: '0.90.0' }));
  return dir;
}

function buildNamedPkgDir(root: string, dir: string, name: string): string {
  const pkgDir = join(root, dir);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '0.90.0' }));
  return pkgDir;
}

function writeRecord(stateDir: string, name: string, version: string, content: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, `${name.replace(/\//g, '+')}@${version}`), content);
}

function buildTarball(root: string): string {
  const srcDir = join(root, 'tgz-src');
  mkdirSync(join(srcDir, 'package'), { recursive: true });
  writeFileSync(
    join(srcDir, 'package', 'package.json'),
    JSON.stringify({ name: '@overdeck/core', version: '0.90.0' }),
  );
  const tarball = join(root, 'core.tgz');
  execFileSync('tar', ['-czf', tarball, 'package'], { cwd: srcDir });
  return tarball;
}

function buildMalformedPkgDir(root: string): string {
  const dir = join(root, 'pkg-malformed');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{ not valid json');
  return dir;
}

function buildMalformedTarball(root: string): string {
  const srcDir = join(root, 'tgz-malformed-src');
  mkdirSync(join(srcDir, 'package'), { recursive: true });
  writeFileSync(join(srcDir, 'package', 'package.json'), '{ not valid json');
  const tarball = join(root, 'core-malformed.tgz');
  execFileSync('tar', ['-czf', tarball, 'package'], { cwd: srcDir });
  return tarball;
}

function baseEnv(root: string): Record<string, string> {
  return {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    STUB_ROOT: root,
    FAKE_NPM_VERSION: '0.90.0',
    NPM_VISIBILITY_POLL_INTERVAL_SECONDS: '0',
    NPM_VISIBILITY_POLL_ATTEMPTS: '3',
    // PAN-6997 NFR-1: set explicitly so the real CI values (if any are
    // present in the parent environment) never leak into a test, since
    // runScript spreads process.env first.
    GITHUB_STEP_SUMMARY: join(root, 'step-summary.md'),
    GITHUB_OUTPUT: join(root, 'github-output.txt'),
    GITHUB_RUN_ID: '424242',
  };
}

function readCallsLog(root: string): string[] {
  try {
    return execFileSync('cat', [join(root, 'calls.log')], { encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

describe('npm-publish-retry-safe.sh', () => {
  it('skips the publish when the version is already visible', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], { ...baseEnv(root), FAKE_NPM_VISIBLE_FROM_VIEW: '1' });

    expect(result.status).toBe(0);
    expect(result.output).toContain('already visible');
    const calls = readCallsLog(root);
    expect(calls.some((line) => line.startsWith('publish'))).toBe(false);
  });

  it('publishes then exits 0 once the version becomes visible', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
      FAKE_NPM_VISIBLE_FROM_VIEW: '3',
    });

    expect(result.status).toBe(0);
    const calls = readCallsLog(root);
    const publishCalls = calls.filter((line) => line.startsWith('publish'));
    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0]).toContain('--ignore-scripts --provenance --access public --tag latest');
  });

  it('treats an E409 previously staged version as staged and polls', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'staged',
      FAKE_NPM_VISIBLE_FROM_VIEW: '2',
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain('already staged');
    const calls = readCallsLog(root);
    const publishCalls = calls.filter((line) => line.startsWith('publish'));
    expect(publishCalls).toHaveLength(1);
  });

  it('fails with exit 3 and the hold steps after an E409 when the poll times out', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'staged',
    });

    expect(result.status).toBe(3);
    expect(result.output).toContain(
      '::error::@overdeck/core@0.90.0 is not visible on npm after 3 checks. npm refused a second publish (E409 previously staged version)',
    );
    expect(result.output).toContain('"Validating"');
    expect(result.output).toContain('https://www.npmjs.com/package/@overdeck/core?activeTab=versions');
    expect(result.output).toContain('npx --yes npm@11 stage list @overdeck/core');
    expect(result.output).toContain('npx --yes npm@11 stage view <stage-id>');
    expect(result.output).toContain('shows @overdeck/core and version 0.90.0');
    expect(result.output).toContain('npx --yes npm@11 stage approve <stage-id>');
    expect(result.output).toContain('Staged Packages in your npmjs.com account settings');
    expect(result.output).toContain('If stage list shows no staged 0.90.0');
    expect(result.output).toContain('Do not publish @overdeck/core@0.90.0 again');
    expect(result.output.indexOf('activeTab=versions')).toBeLessThan(
      result.output.indexOf('npx --yes npm@11 stage list'),
    );
    const calls = readCallsLog(root);
    const viewCalls = calls.filter((line) => line.startsWith('view'));
    expect(viewCalls).toHaveLength(1 + 3);
  });

  it('points at automated review first when a clean publish never becomes visible', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
    });

    expect(result.status).toBe(3);
    expect(result.output).toContain(
      'npm most likely still holds it in automated review, which ends on its own without a maintainer',
    );
    expect(result.output).not.toContain('npm refused a second publish');
    expect(result.output.indexOf('https://www.npmjs.com/package/@overdeck/core?activeTab=versions')).toBeLessThan(
      result.output.indexOf('npx --yes npm@11 stage list'),
    );
  });

  it('defaults to 150 checks when NPM_VISIBILITY_POLL_ATTEMPTS is unset', { timeout: 60_000 }, () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      NPM_VISIBILITY_POLL_ATTEMPTS: '',
      FAKE_NPM_PUBLISH: 'ok',
    });

    expect(result.status).toBe(3);
    expect(result.output).toContain('is not visible on npm after 150 checks');
    const calls = readCallsLog(root);
    const viewCalls = calls.filter((line) => line.startsWith('view'));
    expect(viewCalls).toHaveLength(1 + 150);
  });

  it('stops at the wall-clock deadline and reports the rounds it ran', () => {
    const root = makeRoot();
    installStubNpm(root);
    installFakeClock(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
      NPM_VISIBILITY_POLL_ATTEMPTS: '150',
      NPM_VISIBILITY_POLL_INTERVAL_SECONDS: '0',
      NPM_VISIBILITY_DEADLINE_SECONDS: '250',
      FAKE_CLOCK_STEP: '100',
    });

    expect(result.status).toBe(3);
    const calls = readCallsLog(root);
    const viewCalls = calls.filter((line) => line.startsWith('view @overdeck/core@0.90.0'));
    const n = viewCalls.length - 1;
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThan(150);
    expect(result.output).toContain(`is not visible on npm after ${n} checks`);
  });

  it('propagates a real publish error without polling', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], { ...baseEnv(root), FAKE_NPM_PUBLISH: 'fail' });

    expect(result.status).toBe(1);
    expect(result.output).toContain('E403');
    const calls = readCallsLog(root);
    const viewCalls = calls.filter((line) => line.startsWith('view'));
    expect(viewCalls).toHaveLength(1);
  });

  it('publishes a tarball with the canary dist-tag', () => {
    const root = makeRoot();
    installStubNpm(root);
    const tarball = buildTarball(root);

    const result = runScript(root, ['--tag', 'canary', tarball], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
      FAKE_NPM_VISIBLE_FROM_VIEW: '2',
    });

    expect(result.status).toBe(0);
    const calls = readCallsLog(root);
    const publishCalls = calls.filter((line) => line.startsWith('publish'));
    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0]).toContain(tarball);
    expect(publishCalls[0]).toContain('--tag canary');
  });

  it('waits for the tarball after npm view lists the version', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
      FAKE_NPM_VISIBLE_FROM_VIEW: '2',
      FAKE_TARBALL_OK_FROM: '3',
      NPM_VISIBILITY_POLL_ATTEMPTS: '5',
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain('is visible on npm and its tarball downloads');
    const calls = readCallsLog(root);
    const curlCalls = calls.filter((line) => line.startsWith('curl'));
    expect(curlCalls).toHaveLength(3);
    for (const call of curlCalls) {
      expect(call).toContain('--head');
      expect(call).toContain('https://registry.npmjs.org/@overdeck/core/-/core-0.90.0.tgz');
    }
    const publishCalls = calls.filter((line) => line.startsWith('publish'));
    expect(publishCalls).toHaveLength(1);
  });

  it('skips the publish but still checks the tarball when npm already lists the version', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      FAKE_TARBALL_OK_FROM: '2',
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain('already visible');
    const calls = readCallsLog(root);
    expect(calls.some((line) => line.startsWith('publish'))).toBe(false);
    const curlCalls = calls.filter((line) => line.startsWith('curl'));
    expect(curlCalls).toHaveLength(2);
  });

  it('fails with exit 3 and the tarball message when the tarball never downloads', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
      FAKE_NPM_VISIBLE_FROM_VIEW: '2',
      FAKE_TARBALL_OK_FROM: '0',
    });

    expect(result.status).toBe(3);
    expect(result.output).toContain(
      '::error::@overdeck/core@0.90.0 is listed on npm, but its tarball did not download after 3 checks: https://registry.npmjs.org/@overdeck/core/-/core-0.90.0.tgz',
    );
    expect(result.output).toContain('Do not publish @overdeck/core@0.90.0 again');
    expect(result.output).not.toContain('stage approve');
  });

  it('reads version and tarball in one npm view call', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_PUBLISH: 'ok',
      FAKE_NPM_VISIBLE_FROM_VIEW: '2',
      FAKE_TARBALL_OK_FROM: '3',
      NPM_VISIBILITY_POLL_ATTEMPTS: '5',
    });

    expect(result.status).toBe(0);
    const calls = readCallsLog(root);
    const viewCalls = calls.filter((line) => line.startsWith('view @overdeck/core@0.90.0'));
    expect(viewCalls.length).toBeGreaterThan(0);
    for (const call of viewCalls) {
      expect(call).toContain('version dist.tarball --json --prefer-online');
    }
  });

  it('keeps the tarball timeout message after a pre-publish listing that later flaps away', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], {
      ...baseEnv(root),
      FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      FAKE_NPM_VISIBLE_UNTIL_VIEW: '1',
    });

    expect(result.status).toBe(3);
    expect(result.output).toContain('already visible');
    expect(result.output).toContain(
      '::error::@overdeck/core@0.90.0 is listed on npm, but its tarball did not download after 3 checks: https://registry.npmjs.org/@overdeck/core/-/core-0.90.0.tgz',
    );
    expect(result.output).not.toContain('automated review');
    expect(result.output).not.toContain('"Validating"');
    const calls = readCallsLog(root);
    expect(calls.some((line) => line.startsWith('publish'))).toBe(false);
  });

  it('exits non-zero and does not skip when the tarball package.json is malformed', () => {
    const root = makeRoot();
    installStubNpm(root);
    const tarball = buildMalformedTarball(root);

    const result = runScript(root, ['--tag', 'latest', tarball], { ...baseEnv(root), FAKE_NPM_VISIBLE_FROM_VIEW: '1' });

    expect(result.status).not.toBe(0);
    expect(result.output).not.toContain('already visible');
    const calls = readCallsLog(root);
    expect(calls).toHaveLength(0);
  });

  it('exits non-zero and does not skip when the directory package.json is malformed', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildMalformedPkgDir(root);

    const result = runScript(root, ['--tag', 'latest', dir], { ...baseEnv(root), FAKE_NPM_VISIBLE_FROM_VIEW: '1' });

    expect(result.status).not.toBe(0);
    expect(result.output).not.toContain('already visible');
    const calls = readCallsLog(root);
    expect(calls).toHaveLength(0);
  });

  it('exits 2 with usage on bad arguments', () => {
    const root = makeRoot();
    installStubNpm(root);
    const dir = buildPkgDir(root);
    const env = baseEnv(root);

    const noArgs = runScript(root, [], env);
    expect(noArgs.status).toBe(2);
    expect(noArgs.output).toContain('usage:');

    const missingTag = runScript(root, [dir], env);
    expect(missingTag.status).toBe(2);
    expect(missingTag.output).toContain('usage:');

    const notAPackage = runScript(root, ['--tag', 'latest', join(root, 'nope')], env);
    expect(notAPackage.status).toBe(2);
    expect(notAPackage.output).toContain('usage:');
  });

  it('passes GITHUB_STEP_SUMMARY, GITHUB_OUTPUT and GITHUB_RUN_ID from baseEnv() inside the temp root', () => {
    const root = makeRoot();
    const env = baseEnv(root);

    expect(env.GITHUB_STEP_SUMMARY).toBe(join(root, 'step-summary.md'));
    expect(env.GITHUB_OUTPUT).toBe(join(root, 'github-output.txt'));
    expect(env.GITHUB_RUN_ID).toBe('424242');
  });

  describe('Trusted Publisher cause (PAN-6997)', () => {
    it('names the missing Trusted Publisher and still exits 1 for a primary ENEEDAUTH', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_PUBLISH: 'eneedauth',
      });

      expect(result.status).toBe(1);
      expect(result.output).toContain(
        '::error::@overdeck/core@0.90.0 was not published: npm refused the publish with ENEEDAUTH.',
      );
      expect(result.output).toContain('https://www.npmjs.com/package/@overdeck/core/access');
      expect(result.output).toContain('gh run rerun 424242 --failed');
      expect(existsSync(join(stateDir, '@overdeck+core@0.90.0'))).toBe(false);
    });

    it('names the Trusted Publisher for E404 too', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_PUBLISH: 'e404',
      });

      expect(result.status).toBe(1);
      expect(result.output).toContain('with E404.');
      expect(existsSync(join(stateDir, '@overdeck+core@0.90.0'))).toBe(false);
    });

    it('prints no Trusted Publisher text for a non-auth failure', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_PUBLISH: 'fail',
      });

      expect(result.status).toBe(1);
      expect(result.output).not.toContain('Trusted Publisher');
      expect(existsSync(join(stateDir, '@overdeck+core@0.90.0'))).toBe(false);
    });
  });

  describe('--skip-unpublished (PAN-6403)', () => {
    it('warns and exits 0 without publishing while npm answers E404 for the package', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);

      const result = runScript(root, ['--tag', 'latest', '--skip-unpublished', dir], {
        ...baseEnv(root),
        FAKE_NPM_PACKAGE: 'missing',
      });

      expect(result.status).toBe(0);
      expect(result.output).toContain('::warning::@overdeck/core is not on npm yet');
      expect(result.output).toContain('docs/RELEASING.md');
      const calls = readCallsLog(root);
      expect(calls).toEqual(['view @overdeck/core name']);
    });

    it('fails on any other npm view error', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);

      const result = runScript(root, ['--tag', 'latest', '--skip-unpublished', dir], {
        ...baseEnv(root),
        FAKE_NPM_PACKAGE: 'error',
      });

      expect(result.status).toBe(1);
      expect(result.output).toContain('E500');
      expect(readCallsLog(root).some((line) => line.startsWith('publish'))).toBe(false);
    });

    it('publishes as usual once the package exists on npm', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);

      const result = runScript(root, ['--tag', 'latest', '--skip-unpublished', dir], {
        ...baseEnv(root),
        FAKE_NPM_PACKAGE: 'exists',
        FAKE_NPM_PUBLISH: 'ok',
        FAKE_NPM_VISIBLE_FROM_VIEW: '2',
      });

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls[0]).toBe('view @overdeck/core name');
      expect(calls.filter((line) => line.startsWith('publish'))).toHaveLength(1);
    });
  });

  describe('--secondary (PAN-6997)', () => {
    function buildTimelapsePkgDir(root: string): string {
      return buildNamedPkgDir(root, 'timelapse-pkg', '@overdeck/timelapse');
    }

    it('warns, records failed ENEEDAUTH and exits 0 when a secondary publish is refused', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildTimelapsePkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(
        root,
        ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', '--secondary', '--skip-unpublished', dir],
        { ...baseEnv(root), FAKE_NPM_PACKAGE: 'exists', FAKE_NPM_PUBLISH: 'eneedauth' },
      );

      expect(result.status).toBe(0);
      expect(result.output).toContain(
        '::warning::@overdeck/timelapse@0.90.0 was not published: npm refused the publish with ENEEDAUTH.',
      );
      expect(result.output).toContain('https://www.npmjs.com/package/@overdeck/timelapse/access');
      expect(result.output).toContain('gh run rerun 424242 --job');
      expect(readFileSync(join(stateDir, '@overdeck+timelapse@0.90.0'), 'utf-8')).toBe('failed ENEEDAUTH\n');
    });

    it('records unconfirmed for a non-auth secondary failure the registry cannot see', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildTimelapsePkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(
        root,
        ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', '--secondary', dir],
        { ...baseEnv(root), FAKE_NPM_PUBLISH: 'fail' },
      );

      expect(result.status).toBe(0);
      expect(result.output).toContain(
        '::warning::npm did not confirm the publish of @overdeck/timelapse@0.90.0: npm failed with E403',
      );
      expect(readFileSync(join(stateDir, '@overdeck+timelapse@0.90.0'), 'utf-8')).toBe('unconfirmed E403\n');
    });

    it('records listed when a non-auth secondary failure leaves the version visible', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildTimelapsePkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(
        root,
        ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', '--secondary', dir],
        { ...baseEnv(root), FAKE_NPM_PUBLISH: 'fail', FAKE_NPM_VISIBLE_FROM_VIEW: '2' },
      );

      expect(result.status).toBe(0);
      expect(result.output).not.toContain('was not published');
      expect(result.output).not.toContain('did not confirm');
      expect(readFileSync(join(stateDir, '@overdeck+timelapse@0.90.0'), 'utf-8')).toBe(
        'listed https://registry.npmjs.org/@overdeck/timelapse/-/timelapse-0.90.0.tgz\n',
      );
    });

    it('goes on to the version check when npm view of the package fails and the version is already on npm', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildTimelapsePkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(
        root,
        ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', '--secondary', '--skip-unpublished', dir],
        { ...baseEnv(root), FAKE_NPM_PACKAGE: 'error', FAKE_NPM_VISIBLE_FROM_VIEW: '1' },
      );

      expect(result.status).toBe(0);
      expect(readCallsLog(root).some((line) => line.startsWith('publish'))).toBe(false);
      expect(result.output).toContain('is already visible on npm');
      expect(readFileSync(join(stateDir, '@overdeck+timelapse@0.90.0'), 'utf-8')).toBe(
        'listed https://registry.npmjs.org/@overdeck/timelapse/-/timelapse-0.90.0.tgz\n',
      );
    });

    it('still exits 1 on the same npm view error without --secondary', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildTimelapsePkgDir(root);

      const result = runScript(root, ['--tag', 'latest', '--skip-unpublished', dir], {
        ...baseEnv(root),
        FAKE_NPM_PACKAGE: 'error',
        FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      });

      expect(result.status).toBe(1);
      expect(result.output).toContain('E500');
      expect(readCallsLog(root).some((line) => line.startsWith('publish'))).toBe(false);
    });

    it('rejects --secondary combined with --mode wait', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildTimelapsePkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, '--secondary', dir], baseEnv(root));

      expect(result.status).toBe(2);
      expect(result.output).toContain('usage:');
    });
  });

  describe('--mode publish (PAN-6593)', () => {
    it('publishes without polling and records published', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_PUBLISH: 'ok',
      });

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls.filter((line) => line.startsWith('view @overdeck/core@0.90.0'))).toHaveLength(1);
      expect(calls.filter((line) => line.startsWith('publish'))).toHaveLength(1);
      expect(calls.filter((line) => line.startsWith('curl'))).toHaveLength(0);
      expect(readFileSync(join(stateDir, '@overdeck+core@0.90.0'), 'utf-8')).toBe('published\n');
      expect(result.output).toContain(
        'Published @overdeck/core@0.90.0. The wait step (--mode wait) checks that npm makes it installable.',
      );
    });

    it('records staged on an E409 publish', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_PUBLISH: 'staged',
      });

      expect(result.status).toBe(0);
      expect(result.output).toContain('already staged');
      expect(readFileSync(join(stateDir, '@overdeck+core@0.90.0'), 'utf-8')).toBe('staged\n');
    });

    it('records listed without publishing when the version is already visible', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      });

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls.some((line) => line.startsWith('publish'))).toBe(false);
      expect(readFileSync(join(stateDir, '@overdeck+core@0.90.0'), 'utf-8')).toBe(
        'listed https://registry.npmjs.org/@overdeck/core/-/core-0.90.0.tgz\n',
      );
    });

    it('records unpublished with --skip-unpublished when the package does not exist yet', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(
        root,
        ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', '--skip-unpublished', dir],
        { ...baseEnv(root), FAKE_NPM_PACKAGE: 'missing' },
      );

      expect(result.status).toBe(0);
      expect(result.output).toContain('::warning::@overdeck/core is not on npm yet');
      expect(readFileSync(join(stateDir, '@overdeck+core@0.90.0'), 'utf-8')).toBe('unpublished\n');
    });

    it('exits 1 and writes no record on a real publish failure', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir], {
        ...baseEnv(root),
        FAKE_NPM_PUBLISH: 'fail',
      });

      expect(result.status).toBe(1);
      expect(existsSync(join(stateDir, '@overdeck+core@0.90.0'))).toBe(false);
    });

    it('rejects bad --mode/--state-dir argument combinations with usage and exit 2', () => {
      const root = makeRoot();
      installStubNpm(root);
      const dir = buildPkgDir(root);
      const stateDir = join(root, 'state');
      const env = baseEnv(root);

      const noStateDir = runScript(root, ['--mode', 'publish', '--tag', 'latest', dir], env);
      expect(noStateDir.status).toBe(2);
      expect(noStateDir.output).toContain('usage:');

      const stateDirNoMode = runScript(root, ['--state-dir', stateDir, '--tag', 'latest', dir], env);
      expect(stateDirNoMode.status).toBe(2);
      expect(stateDirNoMode.output).toContain('usage:');

      const bogusMode = runScript(root, ['--mode', 'bogus', '--state-dir', stateDir, '--tag', 'latest', dir], env);
      expect(bogusMode.status).toBe(2);
      expect(bogusMode.output).toContain('usage:');

      const twoPackages = runScript(
        root,
        ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', dir, dir],
        env,
      );
      expect(twoPackages.status).toBe(2);
      expect(twoPackages.output).toContain('usage:');
    });
  });

  describe('--mode wait (PAN-6593)', () => {
    function buildThreePkgs(root: string): { core: string; contracts: string; desktop: string } {
      return {
        core: buildNamedPkgDir(root, 'core-pkg', '@overdeck/core'),
        contracts: buildNamedPkgDir(root, 'contracts-pkg', '@overdeck/contracts'),
        desktop: buildNamedPkgDir(root, 'desktop-pkg', '@overdeck/desktop'),
      };
    }

    it('polls all three packages together and exits 0 once every one is installable', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core, contracts, desktop } = buildThreePkgs(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, contracts, desktop], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW__overdeck_core: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW__overdeck_contracts: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW__overdeck_desktop: '3',
      });

      expect(result.status).toBe(0);
      const visibleLines = result.output
        .split('\n')
        .filter((line) => line.includes('is visible on npm and its tarball downloads.'));
      expect(visibleLines).toHaveLength(3);
      const calls = readCallsLog(root);
      expect(calls.some((line) => line.startsWith('publish'))).toBe(false);
      for (const name of ['core', 'contracts', 'desktop']) {
        expect(calls.filter((line) => line.startsWith(`view @overdeck/${name}@0.90.0`))).toHaveLength(3);
      }
    });

    it('polls packages in shared rounds and reports only the ones still pending', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core, contracts, desktop } = buildThreePkgs(root);
      const stateDir = join(root, 'state');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, contracts, desktop], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW__overdeck_core: '1',
      });

      expect(result.status).toBe(3);
      const calls = readCallsLog(root);
      const viewCalls = calls.filter((line) => line.startsWith('view'));
      expect(viewCalls[0].startsWith('view @overdeck/core@0.90.0')).toBe(true);
      expect(viewCalls[1].startsWith('view @overdeck/contracts@0.90.0')).toBe(true);
      expect(viewCalls[2].startsWith('view @overdeck/desktop@0.90.0')).toBe(true);
      expect(calls.filter((line) => line.startsWith('view @overdeck/core@0.90.0'))).toHaveLength(1);
      expect(calls.filter((line) => line.startsWith('view @overdeck/contracts@0.90.0'))).toHaveLength(3);
      expect(calls.filter((line) => line.startsWith('view @overdeck/desktop@0.90.0'))).toHaveLength(3);
      const errorLines = result.output.split('\n').filter((line) => line.startsWith('::error::'));
      expect(errorLines).toHaveLength(2);
      expect(errorLines.some((line) => line.startsWith('::error::@overdeck/core@0.90.0'))).toBe(false);
      expect(errorLines.some((line) => line.startsWith('::error::@overdeck/contracts@0.90.0'))).toBe(true);
      expect(errorLines.some((line) => line.startsWith('::error::@overdeck/desktop@0.90.0'))).toBe(true);
    });

    it('skips an unpublished record and still waits for the others', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core, contracts, desktop } = buildThreePkgs(root);
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/desktop', '0.90.0', 'unpublished\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, contracts, desktop], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW__overdeck_core: '1',
        FAKE_NPM_VISIBLE_FROM_VIEW__overdeck_contracts: '1',
      });

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls.filter((line) => line.startsWith('view @overdeck/desktop@0.90.0'))).toHaveLength(0);
      expect(result.output).toContain(
        'Skipping the wait for @overdeck/desktop@0.90.0: the publish step skipped it because @overdeck/desktop is not on npm yet.',
      );
    });

    it('exits 0 with no view calls when every record is unpublished', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core, contracts, desktop } = buildThreePkgs(root);
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/core', '0.90.0', 'unpublished\n');
      writeRecord(stateDir, '@overdeck/contracts', '0.90.0', 'unpublished\n');
      writeRecord(stateDir, '@overdeck/desktop', '0.90.0', 'unpublished\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, contracts, desktop], baseEnv(root));

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls.filter((line) => line.startsWith('view'))).toHaveLength(0);
      for (const name of ['core', 'contracts', 'desktop']) {
        expect(result.output).toContain(`Skipping the wait for @overdeck/${name}@0.90.0`);
      }
    });

    it('uses E409 wording only for a staged record and automated-review wording otherwise', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core, contracts } = buildThreePkgs(root);
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/contracts', '0.90.0', 'staged\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, contracts], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
      });

      expect(result.status).toBe(3);
      const errorLines = result.output.split('\n').filter((line) => line.startsWith('::error::'));
      const contractsError = errorLines.find((line) => line.startsWith('::error::@overdeck/contracts@0.90.0'));
      const coreError = errorLines.find((line) => line.startsWith('::error::@overdeck/core@0.90.0'));
      expect(contractsError).toContain('npm refused a second publish (E409 previously staged version)');
      expect(coreError).toContain('npm most likely still holds it in automated review');
    });

    it('keeps the tarball timeout message for a listed record whose tarball never downloads', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core } = buildThreePkgs(root);
      const stateDir = join(root, 'state');
      writeRecord(
        stateDir,
        '@overdeck/core',
        '0.90.0',
        'listed https://registry.npmjs.org/@overdeck/core/-/core-0.90.0.tgz\n',
      );

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_TARBALL_OK_FROM: '0',
      });

      expect(result.status).toBe(3);
      expect(result.output).toContain(
        '::error::@overdeck/core@0.90.0 is listed on npm, but its tarball did not download after 3 checks: https://registry.npmjs.org/@overdeck/core/-/core-0.90.0.tgz',
      );
      expect(result.output).not.toContain('automated review');
    });

    it('skips a failed record, reports it and waits for the others', () => {
      const root = makeRoot();
      installStubNpm(root);
      const core = buildNamedPkgDir(root, 'core-pkg', '@overdeck/core');
      const timelapse = buildNamedPkgDir(root, 'timelapse-pkg', '@overdeck/timelapse');
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/core', '0.90.0', 'published\n');
      writeRecord(stateDir, '@overdeck/timelapse', '0.90.0', 'failed ENEEDAUTH\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, timelapse], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      });

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls.filter((line) => line.startsWith('view @overdeck/timelapse@0.90.0'))).toHaveLength(0);
      expect(result.output).toContain(
        '::warning::@overdeck/timelapse@0.90.0 was not published to npm in this release.',
      );
      const summary = readFileSync(join(root, 'step-summary.md'), 'utf-8');
      expect(summary).toContain('### npm packages not published');
      expect(summary).toContain('`@overdeck/timelapse@0.90.0`');
      const output = readFileSync(join(root, 'github-output.txt'), 'utf-8');
      expect(output).toContain('not_published_notes<<NOT_PUBLISHED_NOTES_EOF');
      expect(output).toContain('## Not published to npm');
      expect(output).toContain('npm refused the publish with ENEEDAUTH');
      expect(output).not.toContain('## npm publish not confirmed');
    });

    it('reports an unconfirmed record separately and does not wait for it', () => {
      const root = makeRoot();
      installStubNpm(root);
      const core = buildNamedPkgDir(root, 'core-pkg', '@overdeck/core');
      const okf = buildNamedPkgDir(root, 'okf-pkg', '@overdeck/okf');
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/core', '0.90.0', 'published\n');
      writeRecord(stateDir, '@overdeck/okf', '0.90.0', 'unconfirmed E500\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core, okf], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      });

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      expect(calls.filter((line) => line.startsWith('view @overdeck/okf@0.90.0'))).toHaveLength(0);
      const output = readFileSync(join(root, 'github-output.txt'), 'utf-8');
      expect(output).toContain('## npm publish not confirmed');
      expect(output).toContain('cannot confirm it is on npm');
      expect(output).not.toContain('## Not published to npm');
    });

    it('writes no summary or output when every package was published', () => {
      const root = makeRoot();
      installStubNpm(root);
      const core = buildNamedPkgDir(root, 'core-pkg', '@overdeck/core');
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/core', '0.90.0', 'published\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, core], {
        ...baseEnv(root),
        NPM_VISIBILITY_POLL_ATTEMPTS: '3',
        FAKE_NPM_VISIBLE_FROM_VIEW: '1',
      });

      expect(result.status).toBe(0);
      expect(existsSync(join(root, 'step-summary.md'))).toBe(false);
      expect(existsSync(join(root, 'github-output.txt'))).toBe(false);
    });

    it('lists an unpublished record with the bootstrap pointer', () => {
      const root = makeRoot();
      installStubNpm(root);
      const desktop = buildNamedPkgDir(root, 'desktop-pkg', '@overdeck/desktop');
      const stateDir = join(root, 'state');
      writeRecord(stateDir, '@overdeck/desktop', '0.90.0', 'unpublished\n');

      const result = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, desktop], baseEnv(root));

      expect(result.status).toBe(0);
      const output = readFileSync(join(root, 'github-output.txt'), 'utf-8');
      expect(output).toContain('its one-time bootstrap publish has not been done');
      const summary = readFileSync(join(root, 'step-summary.md'), 'utf-8');
      expect(summary).toContain('One-time setup per new package');
    });

    it('publishes five packages, tolerates ENEEDAUTH on timelapse, waits for the other four and exits 0', () => {
      const root = makeRoot();
      installStubNpm(root);
      const stateDir = join(root, 'state');
      const core = buildNamedPkgDir(root, 'core-pkg', '@overdeck/core');
      const contracts = buildNamedPkgDir(root, 'contracts-pkg', '@overdeck/contracts');
      const desktop = buildNamedPkgDir(root, 'desktop-pkg', '@overdeck/desktop');
      const okf = buildNamedPkgDir(root, 'okf-pkg', '@overdeck/okf');
      const timelapse = buildNamedPkgDir(root, 'timelapse-pkg', '@overdeck/timelapse');

      const publishEnv = {
        ...baseEnv(root),
        FAKE_NPM_VISIBLE_FROM_VIEW: '2',
        FAKE_NPM_PUBLISH: 'ok',
        FAKE_NPM_PUBLISH__overdeck_timelapse: 'eneedauth',
      };

      for (const pkg of [core, contracts, desktop]) {
        const published = runScript(
          root,
          ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', pkg],
          publishEnv,
        );
        expect(published.status).toBe(0);
      }
      for (const pkg of [okf, timelapse]) {
        const published = runScript(
          root,
          ['--mode', 'publish', '--state-dir', stateDir, '--tag', 'latest', '--secondary', '--skip-unpublished', pkg],
          publishEnv,
        );
        expect(published.status).toBe(0);
      }

      const result = runScript(
        root,
        ['--mode', 'wait', '--state-dir', stateDir, core, contracts, desktop, okf, timelapse],
        { ...baseEnv(root), NPM_VISIBILITY_POLL_ATTEMPTS: '3', FAKE_NPM_VISIBLE_FROM_VIEW: '2' },
      );

      expect(result.status).toBe(0);
      const calls = readCallsLog(root);
      for (const name of ['core', 'contracts', 'desktop', 'okf']) {
        expect(calls.filter((line) => line.startsWith(`view @overdeck/${name}@0.90.0`)).length).toBeGreaterThan(0);
      }
      expect(calls.filter((line) => line.startsWith('view @overdeck/timelapse@0.90.0'))).toHaveLength(1);
      const summary = readFileSync(join(root, 'step-summary.md'), 'utf-8');
      expect(summary).toContain('@overdeck/timelapse@0.90.0');
    });

    it('rejects --mode wait with --tag, with --skip-unpublished, or with no package', () => {
      const root = makeRoot();
      installStubNpm(root);
      const { core } = buildThreePkgs(root);
      const stateDir = join(root, 'state');
      const env = baseEnv(root);

      const withTag = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, '--tag', 'latest', core], env);
      expect(withTag.status).toBe(2);
      expect(withTag.output).toContain('usage:');

      const withSkip = runScript(root, ['--mode', 'wait', '--state-dir', stateDir, '--skip-unpublished', core], env);
      expect(withSkip.status).toBe(2);
      expect(withSkip.output).toContain('usage:');

      const noPackage = runScript(root, ['--mode', 'wait', '--state-dir', stateDir], env);
      expect(noPackage.status).toBe(2);
      expect(noPackage.output).toContain('usage:');
    });
  });
});
