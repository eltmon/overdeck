/**
 * Claude Code transcript storage (PAN-3958 CH-7, D11): the only place that knows
 * where Claude Code keeps session transcripts,
 * `~/.claude/projects/<encoded cwd>/<session-id>.jsonl`, and their subagent
 * transcripts, `<session-id>/subagents/agent-*.jsonl` and
 * `<session-id>/subagents/workflows/<run>/agent-*.jsonl` (PAN-6212).
 *
 * Leaf module: imports only `node:*`, so any layer can import it without
 * creating a cycle. `npm run lint:harness-storage` keeps these paths from being
 * rebuilt anywhere else.
 */
import { existsSync, readdirSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/**
 * Root of Claude Code's per-project transcript directories: `<home>/.claude/projects`.
 * `home` defaults to `os.homedir()`; callers that resolve the home themselves
 * (e.g. `process.env.HOME || homedir()`) pass it so their behavior is unchanged.
 */
export function claudeProjectsRoot(home: string = homedir()): string {
  return join(home, '.claude', 'projects');
}

/**
 * Encode a filesystem path to match Claude Code's project directory naming.
 *
 * Claude Code replaces ALL non-alphanumeric characters (except hyphens) with
 * hyphens when encoding the CWD into the project directory name under
 * ~/.claude/projects/. For example:
 *
 *   /Users/edward.becker/Projects → -Users-edward-becker-Projects
 *   /home/eltmon/Projects         → -home-eltmon-Projects
 *   /tmp/test_under.dot+plus@at   → -tmp-test-under-dot-plus-at
 *
 * This is critical for session file lookup — a mismatch means JSONL files
 * are never found and conversation messages appear permanently empty.
 */
export function encodeClaudeProjectDir(cwdPath: string): string {
  return cwdPath.replace(/[^a-zA-Z0-9-]/g, '-');
}

/** Directory containing Claude Code transcripts for one workspace. */
export function claudeProjectDir(
  cwd: string,
  projectsRoot = join(homedir(), '.claude', 'projects'),
): string {
  return join(projectsRoot, encodeClaudeProjectDir(cwd));
}

/**
 * Compute the deterministic JSONL session file path from cwd + session UUID.
 *
 * Claude Code stores session files at:
 *   ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl
 */
export function sessionFilePath(cwd: string, sessionId: string): string {
  return join(claudeProjectDir(cwd), `${sessionId}.jsonl`);
}

/**
 * Single existence check every Claude resume probe must use. Mirrors the
 * JSONL resolver's `jsonl-missing` detection so stale session IDs are never
 * treated as resumable (PAN-3194).
 */
export function claudeSessionTranscriptExists(cwd: string, sessionId: string): boolean {
  return existsSync(sessionFilePath(cwd, sessionId));
}

const SESSION_DIR_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_TRANSCRIPT_FILE_RE = /^agent-.+\.jsonl$/;

export interface ClaudeSubagentTranscript {
  /** Absolute path of the agent-*.jsonl file. */
  path: string;
  /** UUID name of the session directory that contains it. */
  parentSessionId: string;
}

export interface ClaudeSubagentListing {
  transcripts: ClaudeSubagentTranscript[];
  /** Directory reads that failed for a reason other than ENOENT/ENOTDIR. */
  errors: Array<{ path: string; error: string }>;
}

/**
 * Session directory of a main transcript: `<projectDir>/<sessionId>` for
 * `<projectDir>/<sessionId>.jsonl`. Null when the path is not that session's
 * main transcript (PAN-6221).
 */
export function claudeSessionDirForTranscript(transcriptPath: string, sessionId: string): string | null {
  if (!SESSION_DIR_NAME_RE.test(sessionId)) return null;
  if (basename(transcriptPath) !== `${sessionId}.jsonl`) return null;
  return join(dirname(transcriptPath), sessionId);
}

/**
 * Subagent and workflow-agent transcripts of one session directory:
 * `<sessionDir>/subagents/agent-*.jsonl` and
 * `<sessionDir>/subagents/workflows/<run>/agent-*.jsonl`, sorted by path
 * (PAN-6221). Missing directories yield nothing; other read failures are
 * returned in `errors`. `readDir` is a test seam (defaults to `readdirSync`).
 */
export function listClaudeSessionSubagentTranscripts(
  sessionDir: string,
  readDir: (path: string) => Dirent[] = (path) => readdirSync(path, { withFileTypes: true }),
): { transcripts: string[]; errors: Array<{ path: string; error: string }> } {
  const transcripts: string[] = [];
  const errors: Array<{ path: string; error: string }> = [];
  const tryRead = (dirPath: string): Dirent[] => tryReadDir(dirPath, readDir, errors);
  const subagentsDir = join(sessionDir, 'subagents');

  for (const subagentEntry of tryRead(subagentsDir)) {
    if (subagentEntry.isFile() && AGENT_TRANSCRIPT_FILE_RE.test(subagentEntry.name)) {
      transcripts.push(join(subagentsDir, subagentEntry.name));
      continue;
    }

    if (subagentEntry.isDirectory() && subagentEntry.name === 'workflows') {
      const workflowsDir = join(subagentsDir, subagentEntry.name);
      for (const workflowRunEntry of tryRead(workflowsDir)) {
        if (!workflowRunEntry.isDirectory()) continue;
        const runDir = join(workflowsDir, workflowRunEntry.name);
        for (const runFileEntry of tryRead(runDir)) {
          if (runFileEntry.isFile() && AGENT_TRANSCRIPT_FILE_RE.test(runFileEntry.name)) {
            transcripts.push(join(runDir, runFileEntry.name));
          }
        }
      }
    }
  }

  transcripts.sort((a, b) => a.localeCompare(b));
  return { transcripts, errors };
}

/** Read one directory; ENOENT/ENOTDIR yield nothing, other failures go to `errors`. */
function tryReadDir(
  dirPath: string,
  readDir: (path: string) => Dirent[],
  errors: Array<{ path: string; error: string }>,
): Dirent[] {
  try {
    return readDir(dirPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    errors.push({ path: dirPath, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * Subagent transcripts of every session in one Claude project directory:
 * `<projectDir>/<session>/subagents/agent-*.jsonl` and
 * `<projectDir>/<session>/subagents/workflows/<run>/agent-*.jsonl`.
 * Missing directories yield nothing; other read failures are returned in
 * `errors`. Transcripts are sorted by path. `readDir` is a test seam
 * (defaults to `readdirSync`).
 */
export function listClaudeSubagentTranscripts(
  projectDir: string,
  readDir: (path: string) => Dirent[] = (path) => readdirSync(path, { withFileTypes: true }),
): ClaudeSubagentListing {
  const transcripts: ClaudeSubagentTranscript[] = [];
  const errors: Array<{ path: string; error: string }> = [];

  for (const sessionEntry of tryReadDir(projectDir, readDir, errors)) {
    if (!sessionEntry.isDirectory() || !SESSION_DIR_NAME_RE.test(sessionEntry.name)) continue;
    const parentSessionId = sessionEntry.name;
    const session = listClaudeSessionSubagentTranscripts(join(projectDir, parentSessionId), readDir);
    for (const path of session.transcripts) transcripts.push({ path, parentSessionId });
    errors.push(...session.errors);
  }

  transcripts.sort((a, b) => a.path.localeCompare(b.path));
  return { transcripts, errors };
}
