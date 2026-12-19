/**
 * Stub-UI scanner (PAN-1500).
 *
 * Reads the PR diff for a workspace and emits structured findings for added
 * (+) lines that match the STUB_UI_PATTERNS catalog. The scanner restricts
 * inspection to frontend UI affordance files and degrades gracefully: any
 * internal failure returns an empty array and logs a non-fatal warning.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  STUB_UI_PATTERNS,
  isStubUiFileInScope,
  type StubUiFinding,
} from './stub-ui-patterns.js';

export type { StubUiFinding };

// PAN-5706: argv-only git. The diff base and the changed file names (which a
// branch under review controls) used to sit inside shell strings, so a file
// named like `a$(cmd).tsx` ran a command whenever a review started.
const execFileAsync = promisify(execFile);

/** A diff base must name a revision, never an option. */
function revisionRange(diffBase: string): string {
  if (diffBase.startsWith('-')) throw new Error(`invalid diff base: ${diffBase}`);
  return `${diffBase}...HEAD`;
}

interface ChangedFileEntry {
  path: string;
  status: string;
}

async function listChangedFiles(workspace: string, diffBase: string, env: NodeJS.ProcessEnv | undefined): Promise<ChangedFileEntry[]> {
  // -z: NUL-separated and unquoted, so names with tabs, quotes or non-ASCII bytes are scanned as-is.
  const { stdout } = await execFileAsync(
    'git', ['diff', '--name-status', '-z', '--end-of-options', revisionRange(diffBase)],
    { cwd: workspace, encoding: 'utf-8', maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) },
  );

  const entries: ChangedFileEntry[] = [];
  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; ) {
    const statusField = fields[i++] ?? '';
    if (!statusField) continue;
    const status = statusField[0] ?? 'M';
    // A rename or copy (R100, C075) names the old path, then the new one.
    if (status === 'R' || status === 'C') i++;
    const path = fields[i++] ?? '';
    if (!path) continue;
    entries.push({ path, status });
  }
  return entries;
}

/**
 * Parse a unified-diff hunk header and return the destination starting line.
 * Headers look like `@@ -3,5 +8,9 @@` or `@@ -1 +1 @@`.
 */
function parseHunkHeader(line: string): number | null {
  const match = line.match(/@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
  if (!match) return null;
  return parseInt(match[1], 10);
}

/**
 * Read the diff for a single file and yield every added line with its
 * destination line number. Uses `-U0` so there are no context lines to skip.
 */
async function* addedLinesForFile(
  workspace: string,
  diffBase: string,
  filePath: string,
  env: NodeJS.ProcessEnv | undefined,
): AsyncGenerator<{ lineNumber: number; content: string }> {
  const { stdout } = await execFileAsync(
    // --literal-pathspecs: a name such as `[x]*.tsx` is a file, never a glob.
    'git', ['--literal-pathspecs', 'diff', '-U0', '--end-of-options', revisionRange(diffBase), '--', filePath],
    { cwd: workspace, encoding: 'utf-8', maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) },
  );

  let currentLine = 0;

  for (const rawLine of stdout.split('\n')) {
    if (rawLine.startsWith('@@')) {
      const parsed = parseHunkHeader(rawLine);
      if (parsed !== null) {
        currentLine = parsed;
      }
      continue;
    }

    if (rawLine.startsWith('+++')) continue;
    if (rawLine.startsWith('---')) continue;

    if (rawLine.startsWith('+')) {
      const content = rawLine.slice(1);
      yield { lineNumber: currentLine, content };
      currentLine += 1;
      continue;
    }

    if (rawLine.startsWith(' ')) {
      currentLine += 1;
      continue;
    }

    // Deleted lines do not advance the destination line counter.
  }
}

/**
 * Scan the PR diff in `workspace` against `diffBase` for stub-UI patterns.
 *
 * Returns a list of findings; never throws. Internal failures (git errors,
 * malformed hunks, missing workspace) log a warning and return [].
 * PAN-6772: `env` is the repository's trusted git environment (`trustedGitEnv`), when the caller has one.
 */
export async function scanStubUi(workspace: string, diffBase: string, env?: NodeJS.ProcessEnv): Promise<StubUiFinding[]> {
  try {
    const changedFiles = await listChangedFiles(workspace, diffBase, env);
    const findings: StubUiFinding[] = [];

    for (const { path, status } of changedFiles) {
      if (!isStubUiFileInScope(path, status)) continue;

      for await (const { lineNumber, content } of addedLinesForFile(workspace, diffBase, path, env)) {
        for (const pattern of STUB_UI_PATTERNS) {
          if (pattern.regex.test(content)) {
            findings.push({
              patternId: pattern.id,
              patternLabel: pattern.label,
              filePath: path,
              lineNumber,
              addedLine: content.trimEnd(),
              severity: pattern.severity,
            });
          }
        }
      }
    }

    return findings;
  } catch (err) {
    console.warn(
      `[scanStubUi] Failed to scan workspace ${workspace} against ${diffBase}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return [];
  }
}
