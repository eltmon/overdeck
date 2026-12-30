/**
 * Where conversation search finds transcripts (PAN-2649 D-1): one table with a
 * row for every harness. The sweep, the full reindex, the cost estimate and the
 * watcher all take their files from here.
 *
 * `TRANSCRIPT_SOURCES` is a full `Record`, so a new harness fails the type-check
 * until it has a row. The finding itself is in `conversations/harness-discovery.ts`.
 */
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import type { RuntimeName } from '@overdeck/contracts';

import { discoverSearchTranscripts, folderOfWarning, harnessOfAgentTranscript, listAgentTranscripts, searchTranscriptTrees } from '../conversations/harness-discovery.js';
import { getOverdeckHome } from '../paths.js';
import { reportDenied } from '../runtimes/storage/access-denied.js';
import { acpTranscriptPath } from '../runtimes/storage/acp.js';
import { claudeProjectsRoot, encodeClaudeProjectDir } from '../runtimes/storage/claude-code.js';
import { codexAgentSessionsDir, codexDefaultHome, codexSessionsRoot } from '../runtimes/storage/codex.js';
import { kimiHomeDefault } from '../runtimes/storage/kimi-code.js';
import { museSessionsRoot } from '../runtimes/storage/muse.js';
import { ohmypiUserAgentDir, piSessionsRoot, piUserAgentDir } from '../runtimes/storage/pi.js';
import { primeAgentSessionDir } from '../runtimes/storage/prime-agent.js';
import { harnessOfTranscriptPath } from './transcript-paths.js';

const STAT_CONCURRENCY = 32;
/** Stands for any agent in a displayed folder. */
const ANY_AGENT = 'AGENT';

export interface DiscoveredTranscript {
  path: string;
  harness: RuntimeName;
  mtimeMs: number;
}

export function searchAgentsRoot(): string {
  return join(getOverdeckHome(), 'agents');
}

const agentDir = (): string => join(searchAgentsRoot(), ANY_AGENT);
const acpFolders = (): string[] => [acpTranscriptPath(ANY_AGENT, searchAgentsRoot())];

/** The transcript folders of each harness: the user's own first, then those of Overdeck's agents. */
const TRANSCRIPT_SOURCES: Record<RuntimeName, () => string[]> = {
  'claude-code': () => [claudeProjectsRoot()],
  codex: () => [codexSessionsRoot(codexDefaultHome()), codexAgentSessionsDir(agentDir())],
  pi: () => [piSessionsRoot(piUserAgentDir()), piSessionsRoot(agentDir())],
  ohmypi: () => [piSessionsRoot(ohmypiUserAgentDir()), piSessionsRoot(agentDir())],
  'prime-agent': () => [primeAgentSessionDir(ANY_AGENT, searchAgentsRoot())],
  'kimi-code': () => [join(kimiHomeDefault(), 'sessions')],
  muse: () => [museSessionsRoot(ANY_AGENT, searchAgentsRoot())],
  acp: acpFolders,
  opencode: acpFolders,
  grok: acpFolders,
  antigravity: acpFolders,
};

/** The folders of a harness for display: `~` for the home folder, `<agent>` for any agent. */
export function transcriptFoldersOf(harness: RuntimeName): string[] {
  const home = homedir();
  return TRANSCRIPT_SOURCES[harness]().map((folder) =>
    (folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder).replace(`/${ANY_AGENT}/`, '/<agent>/'));
}

/**
 * Project dirs that must never enter the search index.
 *
 * Background AI utility spawns (conversation titles, summaries, TTS) run
 * `claude -p` from the empty scratch cwd `${OVERDECK_HOME}/tmp/background-ai`,
 * and Claude Code writes a transcript for every one of them. Those transcripts
 * are Overdeck's own prompts — each carrying verbatim excerpts of the real
 * conversation it was summarizing — so indexing them fills search with a
 * machine-made shadow copy of a conversation that belongs to no session any
 * surface can open.
 */
export function isExcludedProjectDir(dirName: string): boolean {
  return dirName === encodeClaudeProjectDir(join(getOverdeckHome(), 'tmp', 'background-ai'));
}

/** The harnesses that keep transcripts in, below or above a folder. */
function harnessesOfFolder(folder: string): RuntimeName[] {
  const parts = folder.split(sep);
  const related = (source: string) => source.split(sep).every((part, index) => index >= parts.length || part === ANY_AGENT || part === parts[index]);
  return (Object.keys(TRANSCRIPT_SOURCES) as RuntimeName[]).filter((harness) => TRANSCRIPT_SOURCES[harness]().some(related));
}

/** The harness that wrote a transcript; where the path does not tell, the agent's own state does. */
export async function harnessOfTranscript(filePath: string): Promise<RuntimeName | null> {
  const [agent] = relative(searchAgentsRoot(), filePath).split(sep);
  return harnessOfTranscriptPath(filePath) ?? await harnessOfAgentTranscript(searchAgentsRoot(), agent!, filePath);
}

/** Every transcript of every harness, newest first. A file that disappears meanwhile, or may not be read, is left out. */
export async function discoverTranscripts(options: {
  signal?: AbortSignal;
  /** Filled with the harnesses that have a folder which cannot be read. */
  unreadable?: Set<RuntimeName>;
} = {}): Promise<DiscoveredTranscript[]> {
  const { signal, unreadable } = options;
  const warnings: string[] = [];
  const files = (await discoverSearchTranscripts({ agentsRoot: searchAgentsRoot(), warnings }))
    .filter((file) => !isExcludedProjectDir(basename(file.projectDir)));
  for (const warning of warnings) for (const harness of harnessesOfFolder(folderOfWarning(warning))) unreadable?.add(harness);
  const found: DiscoveredTranscript[] = [];
  for (let start = 0; start < files.length; start += STAT_CONCURRENCY) {
    signal?.throwIfAborted();
    await Promise.all(files.slice(start, start + STAT_CONCURRENCY).map(async ({ jsonlPath, harness }) => {
      const info = await stat(jsonlPath).catch(reportDenied(jsonlPath, null, () => unreadable?.add(harness)));
      if (info) found.push({ path: jsonlPath, harness, mtimeMs: info.mtimeMs });
    }));
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

/** What the directory watcher polls. The three kinds of folder have different rules (D-8). */
export interface TranscriptWatchPlan {
  /** Folders of Claude project folders. */
  projectRoots: readonly string[];
  /** Small folders, listed fully at every scan. */
  trees?: ReadonlyArray<{ root: string; list: () => Promise<string[]> }>;
  /** The folder of agent folders. */
  agents?: { root: string; list: (name: string) => Promise<string[]> };
}

export function transcriptWatchPlan(): TranscriptWatchPlan {
  const agentsRoot = searchAgentsRoot();
  return {
    projectRoots: [claudeProjectsRoot()],
    trees: searchTranscriptTrees().map(({ root, collect }) => ({
      root,
      list: async () => (await collect()).map((file) => file.jsonlPath),
    })),
    agents: { root: agentsRoot, list: (name) => listAgentTranscripts(agentsRoot, name) },
  };
}
