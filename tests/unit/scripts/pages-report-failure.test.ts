import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-6679: pages-report-failure.sh opens or comments on the tracking issue
// for a failed Pages deploy. A stub gh on PATH logs every call and, for
// "issue list", prints $FAKE_GH_EXISTING (empty when no tracking issue is
// open, a number when one is), standing in for the real --jq filter.
const SCRIPT_SOURCE = new URL('../../../scripts/pages-report-failure.sh', import.meta.url);
const TITLE = 'Token spend report: GitHub Pages deploy failed';
const tempRoots: string[] = [];

const GH_STUB = `#!/usr/bin/env bash
set -euo pipefail
root="\${STUB_ROOT:?}"
log_args=()
for a in "$@"; do
  log_args+=("\${a//$'\\n'/\\\\n}")
done
echo "\${log_args[*]}" >> "$root/calls.log"
case "$1" in
  issue)
    case "$2" in
      list)
        echo "\${FAKE_GH_EXISTING:-}"
        exit 0
        ;;
      comment)
        exit 0
        ;;
      create)
        if [ "\${FAKE_GH_CREATE_FAIL:-0}" = "1" ]; then
          echo 'gh: failed to create issue' >&2
          exit 1
        fi
        exit 0
        ;;
    esac
    ;;
esac
`;

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pages-report-failure-'));
  tempRoots.push(root);
  return root;
}

function installStubGh(root: string): void {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), GH_STUB);
  chmodSync(join(bin, 'gh'), 0o755);
}

function baseEnv(root: string): Record<string, string> {
  return {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    STUB_ROOT: root,
    GH_REPO: 'eltmon/overdeck',
    RUN_URL: 'https://github.com/eltmon/overdeck/actions/runs/123',
    DEPLOY_SHA: 'a1b2c3d4e5f60718293a4b5c6d7e8f9011121314',
  };
}

function runScript(env: Record<string, string>): { ok: boolean; status: number; output: string } {
  try {
    const output = execFileSync('bash', [SCRIPT_SOURCE.pathname], {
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

function readCallsLog(root: string): string[] {
  try {
    return readFileSync(join(root, 'calls.log'), 'utf-8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

describe('pages-report-failure.sh', () => {
  it('creates the tracking issue when none is open', () => {
    const root = makeRoot();
    installStubGh(root);

    const result = runScript(baseEnv(root));

    expect(result.status).toBe(0);
    const calls = readCallsLog(root);
    const createCalls = calls.filter((line) => line.startsWith('issue create'));
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toContain(`--title ${TITLE}`);
    expect(createCalls[0]).toContain('--label bug');
    expect(createCalls[0]).toContain('https://github.com/eltmon/overdeck/actions/runs/123');
    expect(createCalls[0]).toContain('a1b2c3d4e5f60718293a4b5c6d7e8f9011121314');
    expect(calls.some((line) => line.startsWith('issue comment'))).toBe(false);
  });

  it('comments on an existing issue and never creates a new one', () => {
    const root = makeRoot();
    installStubGh(root);

    const result = runScript({ ...baseEnv(root), FAKE_GH_EXISTING: '123' });

    expect(result.status).toBe(0);
    const calls = readCallsLog(root);
    const commentCalls = calls.filter((line) => line.startsWith('issue comment'));
    expect(commentCalls).toHaveLength(1);
    expect(commentCalls[0]).toContain('issue comment 123');
    expect(calls.some((line) => line.startsWith('issue create'))).toBe(false);
    const listCall = calls.find((line) => line.startsWith('issue list'));
    expect(listCall).toContain('--label bug');
    expect(listCall).toContain(`in:title "${TITLE}"`);
  });

  it('exits 2 with no gh call when RUN_URL is unset', () => {
    const root = makeRoot();
    installStubGh(root);
    const env = { ...baseEnv(root), RUN_URL: '' };

    const result = runScript(env);

    expect(result.ok).toBe(false);
    expect(result.status).toBe(2);
    expect(readCallsLog(root)).toHaveLength(0);
  });

  it('exits non-zero when gh issue create fails', () => {
    const root = makeRoot();
    installStubGh(root);

    const result = runScript({ ...baseEnv(root), FAKE_GH_CREATE_FAIL: '1' });

    expect(result.ok).toBe(false);
    expect(result.status).not.toBe(0);
  });
});
