// Contract-gate table parsing, path matching and the pre-push runner for `pan done`
// (PAN-6299). The rows run on the branch after its update from the target, so on the
// tree that is pushed (PAN-7390). A failing, invalid or unreachable row refuses
// `pan done` before it pushes, opens a PR or requests review, so no verification
// attempt is spent. A row whose command already passed on the same tree and merge base
// is not run again (`passed-checks.ts`). Rows run through runQualityGates and its admission queue, exactly
// like any other local gate. See docs/PIPELINE-GATES.md, "Contract gates in pan done".

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { killAllGateProcessGroups, runQualityGates, type QualityGateResult } from '../cloister/validation.js';
import type { WorkspaceLayout } from '../project-repos.js';
import { targetRefOf } from '../projects/stays-local.js';
import { isKeyedRoot } from '../workspace-root-layout.js';
import type { QualityGateConfig } from '../workspace-config.js';
import { compileGlob } from '../xbrief/dag.js';
import { readCheckState, readPassedChecks, recordPassedChecks } from './passed-checks.js';

const execFileAsync = promisify(execFile);

export const CONTRACT_GATES_FILE = 'scripts/contract-gates.json';
export const CONTRACT_GATE_OUTPUT_LINES = 40;

export interface ContractGateRow {
  id: string;
  description: string;
  paths: string[];
  command: string;
  hint: string;
}

export type ContractGateTable = { ok: true; rows: ContractGateRow[] } | { ok: false; error: string };

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

export function parseContractGateTable(json: string, source: string): ContractGateTable {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${source} is not valid JSON: ${message}` };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: `${source}: expected a top-level object` };
  }
  const gates = (parsed as Record<string, unknown>).gates;
  if (!Array.isArray(gates)) {
    return { ok: false, error: `${source}: missing "gates" array` };
  }

  const rows: ContractGateRow[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < gates.length; i++) {
    const raw = gates[i];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, error: `${source}: gates[${i}] is not an object` };
    }
    const row = raw as Record<string, unknown>;

    if (!isNonEmptyString(row.id)) {
      return { ok: false, error: `${source}: gates[${i}] has no non-empty "id"` };
    }
    if (!ID_PATTERN.test(row.id)) {
      return { ok: false, error: `${source}: gates[${i}] id "${row.id}" must match ${ID_PATTERN}` };
    }
    if (seenIds.has(row.id)) {
      return { ok: false, error: `${source}: duplicate gate id "${row.id}"` };
    }
    if (!isNonEmptyString(row.description)) {
      return { ok: false, error: `${source}: gates[${i}] has no non-empty "description"` };
    }
    if (!isNonEmptyString(row.command)) {
      return { ok: false, error: `${source}: gates[${i}] has no non-empty "command"` };
    }
    if (!isNonEmptyString(row.hint)) {
      return { ok: false, error: `${source}: gates[${i}] has no non-empty "hint"` };
    }
    if (!isNonEmptyStringArray(row.paths)) {
      return { ok: false, error: `${source}: gates[${i}] has no non-empty "paths" array of non-empty strings` };
    }

    seenIds.add(row.id);
    rows.push({
      id: row.id,
      description: row.description,
      paths: row.paths,
      command: row.command,
      hint: row.hint,
    });
  }

  return { ok: true, rows };
}

export function matchContractGates(
  rows: readonly ContractGateRow[],
  changedFiles: readonly string[],
): Array<{ row: ContractGateRow; matched: string[] }> {
  const results: Array<{ row: ContractGateRow; matched: string[] }> = [];
  for (const row of rows) {
    const compiled = row.paths.map(compileGlob);
    const matched = changedFiles.filter((file) =>
      compiled.some((pattern) => pattern.regex.test(file) || pattern.exactDirectory === file),
    );
    if (matched.length > 0) results.push({ row, matched });
  }
  return results;
}

export interface ContractGateRoot {
  repoKey: string;
  dir: string;
  targetBranch: string;
  isPolyrepo?: boolean;
  /** PAN-6944: the root's workspace layout; a wrapper or member root labels its files by key. */
  layout?: WorkspaceLayout;
  degradedPolyrepo?: boolean;
  /** PAN-6702: the repository's trusted git environment (`trustedGitEnv`). */
  gitEnv?: NodeJS.ProcessEnv;
}

export interface ContractGateDeps {
  /** null = diff base unresolvable (e.g. no origin/<targetBranch> ref). */
  changedFiles?: (dir: string, base: string, gitEnv?: NodeJS.ProcessEnv) => Promise<string[] | null>;
  runGates?: typeof runQualityGates;
  killGateGroups?: () => number;
  exit?: (code: number) => never;
  warn?: (line: string) => void;
  log?: (line: string) => void;
}

async function defaultChangedFiles(dir: string, base: string, gitEnv?: NodeJS.ProcessEnv): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--name-only', '--no-renames', `${base}...HEAD`], { cwd: dir, ...(gitEnv ? { env: gitEnv } : {}) });
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return null;
  }
}

const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

function formatFailureBlock(
  row: ContractGateRow,
  matched: string[],
  result: QualityGateResult | undefined,
  dir: string,
  repoKey: string,
  keyed: boolean,
): string[] {
  const displayMatched = keyed ? matched.map((file) => `${repoKey}/${file}`) : matched;
  const shown = displayMatched.slice(0, 5);
  const more = displayMatched.length - shown.length;
  const triggeredBy = more > 0 ? `${shown.join(', ')} (+${more} more)` : shown.join(', ');
  const rawOutput = result?.output && result.output.length > 0 ? result.output : result?.error ?? 'did not run';
  const outputLines = rawOutput.replace(ANSI_PATTERN, '').split('\n').slice(-CONTRACT_GATE_OUTPUT_LINES);

  return [
    `  Contract gate failed: ${row.id} — ${row.description}`,
    `    Triggered by: ${triggeredBy}`,
    `    Command: ${row.command}   (in ${dir})`,
    `    Fix: ${row.hint}`,
    `    Output (last ${CONTRACT_GATE_OUTPUT_LINES} lines):`,
    ...outputLines.map((line) => `      ${line}`),
  ];
}

/** Returns pan-done failure lines (empty = pass). */
export async function runContractGateCheck(
  roots: readonly ContractGateRoot[],
  issueId: string,
  deps: ContractGateDeps = {},
): Promise<string[]> {
  const changedFiles = deps.changedFiles ?? defaultChangedFiles;
  const runGates = deps.runGates ?? runQualityGates;
  const killGateGroups = deps.killGateGroups ?? killAllGateProcessGroups;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const log = deps.log ?? ((line: string) => console.log(line));

  const onSigterm = () => {
    killGateGroups();
    exit(143);
  };
  const onSigint = () => {
    killGateGroups();
    exit(130);
  };
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);

  try {
    const failures: string[] = [];

    for (const root of roots) {
      const tablePath = join(root.dir, CONTRACT_GATES_FILE);
      if (!existsSync(tablePath)) continue;

      const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), CONTRACT_GATES_FILE);
      if (!table.ok) {
        failures.push(`  Contract gate table invalid: ${table.error}`);
        continue;
      }

      const base = targetRefOf(issueId, root.targetBranch);
      const files = await changedFiles(root.dir, base, root.gitEnv);
      if (files === null) {
        warn(`  ⚠ Contract gates skipped for ${root.repoKey}: could not diff against ${base}`);
        continue;
      }

      const state = await readCheckState(root.dir, base, root.gitEnv);
      const passed = state ? await readPassedChecks(root.dir, state) : {};
      const matches = matchContractGates(table.rows, files).filter(({ row }) => {
        const time = passed[row.command];
        if (time) log(`  Already passed for this tree, not run again: ${row.id} (${time})`);
        return !time;
      });
      if (matches.length === 0) continue;

      log(`  Running contract gates for ${root.repoKey}: ${matches.map(({ row }) => row.id).join(', ')}`);

      const gates: Record<string, QualityGateConfig> = {};
      for (const { row } of matches) {
        gates[row.id] = { command: row.command, required: false };
      }

      const results = await runGates(gates, root.dir, 'pre_push', { issueId, projectEnv: {} });
      const resultByName = new Map(results.map((result) => [result.name, result]));
      if (state) {
        const green = matches.filter(({ row }) => {
          const result = resultByName.get(row.id);
          return result?.passed === true && !result.skipped;
        });
        await recordPassedChecks(root.dir, base, state, green.map(({ row }) => row.command), root.gitEnv);
      }

      for (const { row, matched } of matches) {
        const result = resultByName.get(row.id);
        if (result?.passed === true) continue;
        failures.push(...formatFailureBlock(row, matched, result, root.dir, root.repoKey, isKeyedRoot(root)));
      }
    }

    return failures;
  } finally {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
  }
}
