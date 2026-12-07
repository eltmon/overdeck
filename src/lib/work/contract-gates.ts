// Contract-gate table parsing and path matching for `pan done` (PAN-6299).
// See docs/PIPELINE-GATES.md, "Contract gates in pan done", once that section exists.

import { compileGlob } from '../xbrief/dag.js';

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
