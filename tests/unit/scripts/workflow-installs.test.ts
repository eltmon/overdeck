import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// PAN-7089 (FR-7): no workflow may call bun install/npm ci directly — every
// install must go through scripts/ci/install-deps.mjs, which retries a
// transient registry failure. Matched on `run:` text, not step names, so a
// renamed step cannot slip past the guard.
const DIRECT_INSTALL = /\bbun\s+(?:install|i|ci)\b|\bnpm\s+(?:ci|clean-install)\b/;
const RETRY_SCRIPT_BUN = 'scripts/ci/install-deps.mjs bun';

export function listYamlFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.ya?ml$/.test(entry)) files.push(full);
    }
  };
  walk(root);
  return files.sort();
}

/** Every step's `run` text in `doc.jobs.*.steps` (a workflow) and `doc.runs.steps` (a composite action). */
function allSteps(doc: unknown): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];
  const jobs = (doc as { jobs?: Record<string, { steps?: unknown }> } | null)?.jobs;
  if (jobs && typeof jobs === 'object') {
    for (const job of Object.values(jobs)) {
      if (Array.isArray(job?.steps)) steps.push(...(job.steps as Array<Record<string, unknown>>));
    }
  }
  const compositeSteps = (doc as { runs?: { steps?: unknown } } | null)?.runs?.steps;
  if (Array.isArray(compositeSteps)) steps.push(...(compositeSteps as Array<Record<string, unknown>>));
  return steps;
}

/** The lines of every step's `run:` text that directly invoke an installer, skipping blanks and `#` comments. */
export function directInstalls(doc: unknown): string[] {
  const hits: string[] = [];
  for (const step of allSteps(doc)) {
    const run = step['run'];
    if (typeof run !== 'string') continue;
    for (const rawLine of run.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (DIRECT_INSTALL.test(line)) hits.push(line);
    }
  }
  return hits;
}

/** Job ids whose steps use oven-sh/setup-bun. */
function jobsUsingSetupBun(doc: unknown): Array<{ id: string; steps: Array<Record<string, unknown>> }> {
  const jobs = (doc as { jobs?: Record<string, { steps?: unknown }> } | null)?.jobs ?? {};
  return Object.entries(jobs)
    .filter(([, job]) => Array.isArray(job?.steps) && (job.steps as Array<Record<string, unknown>>).some(
      (step) => typeof step['uses'] === 'string' && (step['uses'] as string).startsWith('oven-sh/setup-bun'),
    ))
    .map(([id, job]) => ({ id, steps: (job.steps ?? []) as Array<Record<string, unknown>> }));
}

function hasRetryScriptCall(steps: Array<Record<string, unknown>>): boolean {
  return steps.some((step) => typeof step['run'] === 'string' && (step['run'] as string).includes(RETRY_SCRIPT_BUN));
}

/** Scans every `.yml`/`.yaml` under `root` and reports each direct install with its file and the offending line. */
export function scanDirectInstalls(root: string): string[] {
  const offenses: string[] = [];
  for (const file of listYamlFiles(root)) {
    const doc = parseYaml(readFileSync(file, 'utf8'));
    for (const line of directInstalls(doc)) {
      offenses.push(`${relative(process.cwd(), file)}: "${line}" — use node scripts/ci/install-deps.mjs bun (or npm) instead`);
    }
  }
  return offenses;
}

describe('no workflow calls bun install or npm ci directly (PAN-7089)', () => {
  it('finds no direct install under .github', () => {
    const offenses = scanDirectInstalls(join(process.cwd(), '.github'));
    expect(offenses, offenses.join('\n')).toEqual([]);
  });

  it('every job that sets up bun also calls the retry script', () => {
    const missing: string[] = [];
    for (const file of listYamlFiles(join(process.cwd(), '.github', 'workflows'))) {
      const doc = parseYaml(readFileSync(file, 'utf8'));
      for (const job of jobsUsingSetupBun(doc)) {
        if (!hasRetryScriptCall(job.steps)) {
          missing.push(`${relative(process.cwd(), file)}: job "${job.id}" sets up bun but has no run calling ${RETRY_SCRIPT_BUN}`);
        }
      }
    }
    expect(missing, missing.join('\n')).toEqual([]);
  });
});

describe('scanDirectInstalls reports the file, the offending line and the fix (install-guard.ac1)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'overdeck-workflow-installs-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a direct install with the file name, the line, and the replacement command', () => {
    writeFileSync(
      join(dir, 'broken.yml'),
      'jobs:\n  build:\n    steps:\n      - name: Install\n        run: bun install --frozen-lockfile\n',
    );

    const offenses = scanDirectInstalls(dir);

    expect(offenses).toHaveLength(1);
    expect(offenses[0]).toContain('broken.yml');
    expect(offenses[0]).toContain('bun install --frozen-lockfile');
    expect(offenses[0]).toContain('node scripts/ci/install-deps.mjs bun');
  });

  it('reports nothing for a fixture that already uses the retry script', () => {
    writeFileSync(
      join(dir, 'fixed.yml'),
      'jobs:\n  build:\n    steps:\n      - name: Install\n        run: node scripts/ci/install-deps.mjs bun\n',
    );

    expect(scanDirectInstalls(dir)).toEqual([]);
  });
});

describe('directInstalls(doc) (install-guard.ac2)', () => {
  it.each([
    ['a one-line run', 'jobs:\n  a:\n    steps:\n      - run: bun install --frozen-lockfile\n', ['bun install --frozen-lockfile']],
    [
      'one inside a multi-line run',
      'jobs:\n  a:\n    steps:\n      - run: |\n          echo hi\n          bun install --frozen-lockfile\n',
      ['bun install --frozen-lockfile'],
    ],
    ['a composite action', 'runs:\n  using: composite\n  steps:\n    - run: bun ci\n      shell: bash\n', ['bun ci']],
    ['npm ci', 'jobs:\n  a:\n    steps:\n      - run: npm ci\n', ['npm ci']],
  ])('reports %s', (_label, yaml, expected) => {
    expect(directInstalls(parseYaml(yaml))).toEqual(expected);
  });

  it.each([
    ['the retry script call', 'jobs:\n  a:\n    steps:\n      - run: node scripts/ci/install-deps.mjs bun\n'],
    ['a shell comment naming an install', 'jobs:\n  a:\n    steps:\n      - run: |\n          # bun install --frozen-lockfile\n          echo done\n'],
    ['a global npm install', 'jobs:\n  a:\n    steps:\n      - run: npm install -g x\n'],
  ])('reports nothing for %s', (_label, yaml) => {
    expect(directInstalls(parseYaml(yaml))).toEqual([]);
  });
});

describe('jobs using oven-sh/setup-bun without the retry script (install-guard.ac3)', () => {
  it('fails when a job sets up bun but never calls the retry script', () => {
    const doc = parseYaml(
      'jobs:\n  a:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n      - run: echo "forgot to install"\n',
    );
    const missing = jobsUsingSetupBun(doc).filter((job) => !hasRetryScriptCall(job.steps));
    expect(missing.map((job) => job.id)).toEqual(['a']);
  });

  it('passes when the job calls the retry script', () => {
    const doc = parseYaml(
      'jobs:\n  a:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n      - run: node scripts/ci/install-deps.mjs bun\n',
    );
    const missing = jobsUsingSetupBun(doc).filter((job) => !hasRetryScriptCall(job.steps));
    expect(missing).toEqual([]);
  });
});
