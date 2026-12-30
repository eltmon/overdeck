/**
 * Per-harness session discovery sources (PAN-2224).
 *
 * Enumerates JSONL session files without parsing metadata. Missing roots are
 * skipped silently; permission failures are reported through warnings.
 */

import { listMuseSessionPaths, museDataHome } from '../runtimes/storage/muse.js';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import { basename, join } from 'path';
import { claudeProjectsRoot } from '../runtimes/storage/claude-code.js';
import { codexAgentHome, codexAgentSessionsDir, codexDefaultHome, codexSessionsRoot } from '../runtimes/storage/codex.js';
import { ohmypiUserAgentDir, piSessionsRoot, piUserAgentDir } from '../runtimes/storage/pi.js';
import { ACP_TRANSCRIPT_FILE } from '../runtimes/storage/acp.js';
import { isAccessDenied } from '../runtimes/storage/access-denied.js';
import { kimiHomeDefault, listKimiWirePaths } from '../runtimes/storage/kimi-code.js';
import { listPrimeAgentSessionFiles, PRIME_AGENT_SESSION_DIR } from '../runtimes/storage/prime-agent.js';

const AGENT_DIR_CONCURRENCY = 8;
const PERMISSION_DENIED = 'Permission denied while scanning ';

const warnDenied = (warnings: string[]) => (folder: string): void => { warnings.push(`${PERMISSION_DENIED}${folder}`); };

/** The folder a discovery warning is about. */
export function folderOfWarning(warning: string): string {
  return warning.slice(PERMISSION_DENIED.length);
}

export type DiscoveredHarness = 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity';

export interface DiscoveredFile {
  jsonlPath: string;
  projectDir: string;
  harness: DiscoveredHarness;
}

export interface DiscoverySource {
  harness: DiscoveredHarness | 'agent-dirs';
  roots: () => string[];
  collect: (root: string, warnings?: string[], targetEncodings?: string[]) => Promise<DiscoveredFile[]>;
}

type AgentStateHarness = DiscoveredHarness | string;

/** The folders Pi, Oh My Pi and Codex write to when a person starts them. */
const harnessTrees: Array<DiscoverySource & { harness: DiscoveredHarness }> = [
  {
    harness: 'pi',
    roots: () => [piSessionsRoot(piUserAgentDir())],
    collect: (root, warnings) => collectPiFamilyRoot(root, 'pi', warnings),
  },
  {
    harness: 'ohmypi',
    roots: () => [piSessionsRoot(ohmypiUserAgentDir())],
    collect: (root, warnings) => collectPiFamilyRoot(root, 'ohmypi', warnings),
  },
  {
    harness: 'codex',
    roots: () => [codexSessionsRoot(codexDefaultHome())],
    collect: (root, warnings) => collectJsonlFiles(root, root, 'codex', warnings ?? []),
  },
];

const discoverySources: DiscoverySource[] = [
  {
    harness: 'claude-code',
    roots: () => [claudeProjectsRoot()],
    collect: collectClaudeProjectFiles,
  },
  ...harnessTrees,
  {
    harness: 'agent-dirs',
    roots: () => [join(homedir(), '.overdeck', 'agents')],
    collect: (root, warnings) => collectAgentDirFiles(root, warnings),
  },
];

export async function discoverJsonlFiles(
  warnings: string[] = [],
  targetEncodings?: string[],
): Promise<DiscoveredFile[]> {
  const result: DiscoveredFile[] = [];
  for (const source of discoverySources) {
    for (const root of source.roots()) {
      result.push(...await source.collect(root, warnings, targetEncodings));
    }
  }
  return result;
}

/** Where conversation search looks for one harness's transcripts outside the agent folders. */
export interface TranscriptTree {
  harness: DiscoveredHarness;
  root: string;
  collect: (warnings?: string[]) => Promise<DiscoveredFile[]>;
}

/**
 * The folders the harnesses themselves write to, without Claude's and the agent
 * folders. Kimi is only here: the Sessions scan would read its files with the
 * Claude metadata parser (PAN-2649 D-1).
 */
export function searchTranscriptTrees(): TranscriptTree[] {
  const trees = harnessTrees.flatMap((source) => source.roots().map((root) => ({
    harness: source.harness,
    root,
    collect: (warnings?: string[]) => source.collect(root, warnings),
  })));
  const kimiRoot = join(kimiHomeDefault(), 'sessions');
  return [...trees, { harness: 'kimi-code', root: kimiRoot, collect: (warnings) => collectKimiFiles(kimiRoot, warnings) }];
}

/**
 * Every transcript conversation search indexes (PAN-2649): the files of
 * `discoverJsonlFiles` plus Kimi's and Prime Agent's.
 */
export async function discoverSearchTranscripts(options: { agentsRoot: string; warnings?: string[] }): Promise<DiscoveredFile[]> {
  const warnings = options.warnings ?? [];
  const result = await collectClaudeProjectFiles(claudeProjectsRoot(), warnings);
  for (const tree of searchTranscriptTrees()) result.push(...await tree.collect(warnings));
  result.push(...await collectAgentDirFiles(options.agentsRoot, warnings, { primeAgent: true }));
  return result;
}

/** The transcript paths in one agent folder. It does not look up which harness wrote a Pi or ACP file. */
export async function listAgentTranscripts(agentsRoot: string, name: string): Promise<string[]> {
  const files = await collectOneAgentDir(agentsRoot, name, [], { primeAgent: true, resolveHarness: async () => null });
  return files.map((file) => file.jsonlPath);
}

/** Which harness wrote a file in an agent folder, by that agent's own state. */
export async function harnessOfAgentTranscript(agentsRoot: string, name: string, jsonlPath: string): Promise<DiscoveredHarness | null> {
  const files = await collectOneAgentDir(agentsRoot, name, [], { primeAgent: true });
  return files.find((file) => file.jsonlPath === jsonlPath)?.harness ?? null;
}

async function collectKimiFiles(root: string, warnings: string[] = []): Promise<DiscoveredFile[]> {
  try {
    const files = await listKimiWirePaths(root, warnDenied(warnings));
    return files.map((jsonlPath) => ({ projectDir: root, jsonlPath, harness: 'kimi-code' }));
  } catch (err) {
    if (isAccessDenied(err)) warnings.push(`${PERMISSION_DENIED}${root}`);
    return [];
  }
}

async function collectClaudeProjectFiles(
  claudeProjectsDir: string,
  warnings: string[] = [],
  targetEncodings?: string[],
): Promise<DiscoveredFile[]> {
  const result: DiscoveredFile[] = [];

  let projectDirs: string[];
  try {
    const entries = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
    projectDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => join(claudeProjectsDir, e.name));
  } catch (err) {
    if (isMissingRoot(err)) return result;
    if (isAccessDenied(err)) {
      warnings.push(`${PERMISSION_DENIED}${claudeProjectsDir}`);
    }
    return result;
  }

  for (const projectDir of projectDirs) {
    if (targetEncodings && !projectDirMatchesAnyTarget(projectDir, targetEncodings)) continue;
    await collectJsonlFiles(projectDir, projectDir, 'claude-code', warnings, result);
  }

  return result;
}

async function collectPiFamilyRoot(
  root: string,
  harness: 'pi' | 'ohmypi',
  warnings: string[] = [],
): Promise<DiscoveredFile[]> {
  const result: DiscoveredFile[] = [];
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (isMissingRoot(err)) return result;
    if (isAccessDenied(err)) {
      warnings.push(`${PERMISSION_DENIED}${root}`);
    }
    return result;
  }

  for (const entry of entries) {
    const name = String(entry.name);
    const fullPath = join(root, name);
    if (entry.isFile() && name.endsWith('.jsonl')) {
      result.push({ projectDir: root, jsonlPath: fullPath, harness });
    } else if (entry.isDirectory()) {
      await collectJsonlFiles(fullPath, fullPath, harness, warnings, result);
    }
  }

  return result;
}

interface AgentDirOptions {
  /** Also Prime Agent's sessions, which the Sessions scan must not get (PAN-2649 D-1). */
  primeAgent?: boolean;
  resolveHarness?: (agentDir: string, name: string) => Promise<AgentStateHarness | null>;
}

async function collectAgentDirFiles(root: string, warnings: string[] = [], options: AgentDirOptions = {}): Promise<DiscoveredFile[]> {
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (isMissingRoot(err)) return [];
    if (isAccessDenied(err)) warnings.push(`${PERMISSION_DENIED}${root}`);
    return [];
  }
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => String(entry.name));
  // PAN-6484: bounded concurrency; per-index buckets keep the sequential order.
  const perDir: DiscoveredFile[][] = new Array(dirs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < dirs.length) {
      const index = next++;
      perDir[index] = await collectOneAgentDir(root, dirs[index]!, warnings, options);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AGENT_DIR_CONCURRENCY, dirs.length) }, worker));
  return perDir.flat();
}

/** state.json's harness (authoritative), falling back to the conversation record for conv-/conversation- dirs. */
async function resolveAgentHarness(agentDir: string, name: string): Promise<AgentStateHarness | null> {
  let agentHarness = await readAgentHarness(agentDir);
  if (!agentHarness && (name.startsWith('conv-') || name.startsWith('conversation-'))) {
    const { getConversationByTmuxSession } = await import('../overdeck/conversations.js');
    agentHarness = getConversationByTmuxSession(name)?.harness ?? null;
  }
  return agentHarness;
}

function resolvePiHarness(agentHarness: AgentStateHarness | null): 'pi' | 'ohmypi' {
  return agentHarness === 'pi' || agentHarness === 'ohmypi' ? agentHarness : 'ohmypi';
}

async function collectPrimeAgentFiles(root: string, name: string, warnings: string[]): Promise<DiscoveredFile[]> {
  const files = await listPrimeAgentSessionFiles(root, [name], warnDenied(warnings));
  return files.map(({ file }) => ({ projectDir: join(root, name), jsonlPath: file, harness: 'prime-agent' }));
}

async function collectOneAgentDir(root: string, name: string, warnings: string[], options: AgentDirOptions): Promise<DiscoveredFile[]> {
  const agentDir = join(root, name);
  const resolveHarness = options.resolveHarness ?? resolveAgentHarness;
  let dirEntries: import('fs').Dirent[];
  try {
    dirEntries = await fs.readdir(agentDir, { withFileTypes: true });
  } catch (err) {
    if (!isAccessDenied(err)) return [];
    warnings.push(`${PERMISSION_DENIED}${agentDir}`);
    // PAN-6484 CodeRabbit: the agent dir can be unlistable (search but not read
    // permission) while its known children still are — probe them directly
    // instead of silently losing every transcript under this agent. Root-level
    // files (ACP, pi work-agent jsonl) still need the listing, same as before.
    const known = await collectKnownAgentSubdirs(root, name, warnings);
    return options.primeAgent ? [...known, ...await collectPrimeAgentFiles(root, name, warnings)] : known;
  }
  // A symlinked sessions/codex-home/muse-data dir counts: the old direct readdir followed symlinks.
  const subdirs = new Set(dirEntries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => String(e.name)));
  const rootFiles = dirEntries.filter((e) => e.isFile()).map((e) => String(e.name));
  const acpFiles = rootFiles.filter((file) => file === ACP_TRANSCRIPT_FILE);
  const piFiles = rootFiles.filter(isPiWorkAgentJsonl);
  const hasPiSessions = subdirs.has(basename(piSessionsRoot(agentDir)));
  let museDirName: string | null = null;
  try { museDirName = basename(museDataHome(name, root)); } catch { /* not a valid Muse agent id */ }

  const result: DiscoveredFile[] = [];
  if (hasPiSessions || acpFiles.length > 0 || piFiles.length > 0) {
    const agentHarness = await resolveHarness(agentDir, name);
    const piHarness = resolvePiHarness(agentHarness);
    const acpHarness = agentHarness === 'opencode' ? 'opencode' : agentHarness === 'grok' ? 'grok' : agentHarness === 'antigravity' ? 'antigravity' : 'acp';
    if (hasPiSessions) result.push(...await collectPiFamilyRoot(piSessionsRoot(agentDir), piHarness, warnings));
    // Same order as before: ACP and pi root files in directory-listing order.
    for (const file of rootFiles) {
      if (file === ACP_TRANSCRIPT_FILE) result.push({ projectDir: agentDir, jsonlPath: join(agentDir, file), harness: acpHarness });
      else if (isPiWorkAgentJsonl(file)) result.push({ projectDir: agentDir, jsonlPath: join(agentDir, file), harness: piHarness });
    }
  }
  if (subdirs.has(basename(codexAgentHome(agentDir)))) {
    await collectJsonlFiles(codexAgentSessionsDir(agentDir), codexAgentSessionsDir(agentDir), 'codex', warnings, result);
  }
  if (museDirName !== null && subdirs.has(museDirName)) {
    for (const jsonlPath of await listMuseSessionPaths(name, root, warnDenied(warnings))) {
      result.push({ projectDir: agentDir, jsonlPath, harness: 'muse' });
    }
  }
  if (options.primeAgent && subdirs.has(PRIME_AGENT_SESSION_DIR)) result.push(...await collectPrimeAgentFiles(root, name, warnings));
  return result;
}

/**
 * Permission-denied fallback for `collectOneAgentDir`: probes the three
 * subdir-rooted sources directly (each resolves its own path and reads it
 * independently), the way discovery did before the single-readdir
 * optimization. Root-level files (ACP, pi work-agent jsonl) cannot be found
 * without listing `agentDir` itself, so they stay lost in this case.
 */
async function collectKnownAgentSubdirs(root: string, name: string, warnings: string[]): Promise<DiscoveredFile[]> {
  const agentDir = join(root, name);
  const result: DiscoveredFile[] = [];
  const piHarness = resolvePiHarness(await resolveAgentHarness(agentDir, name));
  result.push(...await collectPiFamilyRoot(piSessionsRoot(agentDir), piHarness, warnings));
  await collectJsonlFiles(codexAgentSessionsDir(agentDir), codexAgentSessionsDir(agentDir), 'codex', warnings, result);
  try {
    for (const jsonlPath of await listMuseSessionPaths(name, root, warnDenied(warnings))) {
      result.push({ projectDir: agentDir, jsonlPath, harness: 'muse' });
    }
  } catch {
    // not a valid Muse agent id
  }
  return result;
}

async function collectJsonlFiles(
  projectDir: string,
  dir: string,
  harness: DiscoveredHarness,
  warnings: string[] = [],
  result: DiscoveredFile[] = [],
): Promise<DiscoveredFile[]> {
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissingRoot(err)) return result;
    if (isAccessDenied(err)) {
      warnings.push(`${PERMISSION_DENIED}${dir}`);
    }
    return result;
  }
  for (const entry of entries) {
    const name = String(entry.name);
    const fullPath = join(dir, name);
    if (entry.isFile() && name.endsWith('.jsonl')) {
      result.push({ projectDir, jsonlPath: fullPath, harness });
    } else if (entry.isDirectory()) {
      await collectJsonlFiles(projectDir, fullPath, harness, warnings, result);
    }
  }
  return result;
}

async function readAgentHarness(agentDir: string): Promise<AgentStateHarness | null> {
  try {
    const raw = await fs.readFile(join(agentDir, 'state.json'), 'utf8');
    const parsed = JSON.parse(raw) as { harness?: unknown };
    return typeof parsed.harness === 'string' ? parsed.harness : null;
  } catch {
    return null;
  }
}

function isPiWorkAgentJsonl(name: string): boolean {
  return /^[^/]+_[^/]+\.jsonl$/.test(name);
}

function projectDirMatchesAnyTarget(projectDir: string, targetEncodings: string[]): boolean {
  const hash = basename(projectDir);
  return targetEncodings.some((enc) => hash === enc || hash.startsWith(enc + '-'));
}

function isMissingRoot(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}
