import { readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

import type { Command } from 'commander';

import { syncManifestPages } from '../../lib/wiki/artifacts/embeddings.js';
import { extractArtifact } from '../../lib/wiki/artifacts/extract.js';
import { syncGallery } from '../../lib/wiki/artifacts/gallery.js';
import { readObservations, recordObservation } from '../../lib/wiki/artifacts/observe.js';
import { parseArtifactRef, snapshotArtifact } from '../../lib/wiki/artifacts/snapshot.js';
import type { ArtifactMeta } from '../../lib/wiki/artifacts/types.js';
import { ingestConversations } from '../../lib/wiki/conversations.js';
import { initWiki } from '../../lib/wiki/init.js';
import { lintWiki } from '../../lib/wiki/lint.js';
import { syncNav } from '../../lib/wiki/nav.js';
import { isWikiRoot, scanWiki } from '../../lib/wiki/scan.js';

async function findWikiRootUpward(startDir: string): Promise<string | null> {
  let current = startDir;
  for (;;) {
    if (await isWikiRoot(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function printNoWikiMessage(dir: string): void {
  console.error(`No wiki found at or above ${dir}: a wiki folder has index.md and log.md. Run pan wiki init first.`);
}

function printError(error: unknown): void {
  console.error(error instanceof Error ? error.message : String(error));
}

const SINCE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseNonNegativeInt(value: string, flag: string): number | null {
  if (!/^\d+$/.test(value)) {
    console.error(`Invalid ${flag}: "${value}" is not a non-negative integer.`);
    return null;
  }
  return Number.parseInt(value, 10);
}

async function resolveWikiRoot(startDir: string): Promise<string | null> {
  const root = await findWikiRootUpward(startDir);
  if (root === null) {
    printNoWikiMessage(startDir);
  }
  return root;
}

const ARTIFACT_KINDS: readonly ArtifactMeta['kind'][] = ['html', 'markdown', 'text', 'other'];
const FETCHED_BY: readonly ArtifactMeta['fetched_by'][] = ['file', 'url', 'tool'];
const FETCH_TIMEOUT_MS = 30_000;

interface SnapshotOptions {
  version: string;
  title: string;
  url: string;
  updatedAt: string;
  kind: string;
  file?: string;
  fromUrl?: string;
  fetchedBy?: string;
}

/** Read the content for `pan wiki artifact snapshot`; null after printing why it cannot. */
async function readSnapshotContent(options: SnapshotOptions): Promise<Buffer | null> {
  if (options.file !== undefined) return readFile(resolve(options.file));
  const url = options.fromUrl ?? '';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    console.error(`Invalid --from-url: "${url}" is not a URL.`);
    return null;
  }
  if (parsed.protocol !== 'https:') {
    console.error(`Invalid --from-url: "${url}" must be an https: URL.`);
    return null;
  }
  const response = await fetch(parsed, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (response.url !== '' && new URL(response.url).protocol !== 'https:') {
    console.error(`GET ${url} was redirected to a non-https URL: ${response.url}`);
    return null;
  }
  if (!response.ok) {
    console.error(`GET ${url} failed: ${response.status} ${response.statusText}`.trim());
    return null;
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Registers `pan wiki artifact snapshot|extract|observe|pages|gallery`
 * (PAN-6400, WI-7): bring claude.ai artifacts and their diagrams into a wiki
 * with no model call.
 */
function configureWikiArtifactCommand(wiki: Command): void {
  const artifact = wiki
    .command('artifact')
    .description('Snapshot claude.ai artifacts, extract their diagrams and track which version each came from');

  artifact
    .command('snapshot <slug> [dir]')
    .description('Store one artifact version as an immutable snapshot under raw/artifacts/<slug>@<version>/')
    .requiredOption('--version <id>', 'The artifact version id')
    .requiredOption('--title <text>', 'The artifact title')
    .requiredOption('--url <url>', 'The artifact URL')
    .requiredOption('--updated-at <iso>', 'When the artifact version was published (ISO time)')
    .option('--kind <kind>', 'Content kind: html, markdown, text or other', 'html')
    .option('--file <path>', 'Read the content from this file')
    .option('--from-url <url>', 'GET the content from this https: URL (an artifact published to the web)')
    .option('--fetched-by <how>', 'How the content was fetched: file, url or tool (default: file with --file, url with --from-url)')
    .action(async (slug: string, dir: string | undefined, options: SnapshotOptions) => {
      if ((options.file === undefined) === (options.fromUrl === undefined)) {
        console.error('Give exactly one of --file <path> or --from-url <url>.');
        process.exitCode = 1;
        return;
      }
      const kind = options.kind as ArtifactMeta['kind'];
      if (!ARTIFACT_KINDS.includes(kind)) {
        console.error(`Invalid --kind: "${options.kind}" must be one of ${ARTIFACT_KINDS.join(', ')}.`);
        process.exitCode = 1;
        return;
      }
      const fetchedBy = (options.fetchedBy ?? (options.file !== undefined ? 'file' : 'url')) as ArtifactMeta['fetched_by'];
      if (!FETCHED_BY.includes(fetchedBy)) {
        console.error(`Invalid --fetched-by: "${options.fetchedBy}" must be one of ${FETCHED_BY.join(', ')}.`);
        process.exitCode = 1;
        return;
      }
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const content = await readSnapshotContent(options);
        if (content === null) {
          process.exitCode = 1;
          return;
        }
        const result = await snapshotArtifact(rootDir, {
          slug,
          version: options.version,
          title: options.title,
          url: options.url,
          updated_at: options.updatedAt,
          kind,
          fetched_by: fetchedBy,
          content,
        });
        console.log(`${result.created ? 'created' : 'already snapshotted'} ${result.dir}`);
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  artifact
    .command('extract <ref> [dir]')
    .description('Extract the diagrams of a snapshot (<slug>@<version>) into the assets folder and the manifest')
    .option('--json', 'Print the result as JSON')
    .action(async (refText: string, dir: string | undefined, options: { json?: boolean }) => {
      const ref = parseArtifactRef(refText);
      if (ref === null) {
        console.error(`Invalid snapshot reference: "${refText}" must be <slug>@<version>.`);
        process.exitCode = 1;
        return;
      }
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const result = await extractArtifact(rootDir, ref);
        if (options.json) {
          console.log(JSON.stringify(result));
          return;
        }
        for (const id of result.written) console.log(`written ${id}`);
        for (const id of result.unchanged) console.log(`unchanged ${id}`);
        for (const id of result.superseded) console.log(`superseded ${id}`);
        for (const id of result.needsReview) console.log(`needs-review ${id}`);
        for (const u of result.unsupported) console.log(`unsupported ${u.kind} ${u.hint}: ${u.reason}`);
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  artifact
    .command('observe <slug> [dir]')
    .description("Record an artifact's live version in raw/artifacts/live.yaml for the staleness check")
    .requiredOption('--version <id>', 'The live version id')
    .requiredOption('--updated-at <iso>', 'When the live version was published (ISO time)')
    .action(async (slug: string, dir: string | undefined, options: { version: string; updatedAt: string }) => {
      if (parseArtifactRef(`${slug}@${options.version}`) === null) {
        console.error('Invalid artifact slug or version');
        process.exitCode = 1;
        return;
      }
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        await recordObservation(rootDir, slug, { version: options.version, updated_at: options.updatedAt });
        const stored = (await readObservations(rootDir))[slug];
        console.log(`${slug} version ${stored.version} updated_at ${stored.updated_at} observed_at ${stored.observed_at}`);
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  artifact
    .command('pages [dir]')
    .description("Rewrite each diagram's pages list and each caption's version from the wiki's embeddings")
    .action(async (dir: string | undefined) => {
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const result = await syncManifestPages(rootDir);
        for (const id of result.pagesChanged) console.log(`pages ${id}`);
        for (const id of result.captionsChanged) console.log(`caption ${id}`);
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  artifact
    .command('gallery [dir]')
    .description('Write the diagrams gallery page from the manifest')
    .action(async (dir: string | undefined) => {
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const result = await syncGallery(rootDir);
        console.log(`${result.changed ? 'changed' : 'unchanged'} ${result.path}`);
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });
}

/**
 * Registers `pan wiki init|scan|nav|lint` (WI-7a), `pan wiki ingest-conversations`
 * (WI-7b) and the `pan wiki artifact` verbs (PAN-6400).
 */
export function configureWikiCommand(program: Command): void {
  const wiki = program
    .command('wiki')
    .description('Build and maintain a Karpathy-style LLM wiki with a required reading path');

  wiki
    .command('init [dir]')
    .description('Scaffold a new wiki: raw/, wiki/, index.md, log.md, wiki/toc.md and a schema file')
    .option('--schema <file>', 'Schema file to write: CLAUDE.md or AGENTS.md', 'CLAUDE.md')
    .action(async (dir: string | undefined, options: { schema: string }) => {
      if (options.schema !== 'CLAUDE.md' && options.schema !== 'AGENTS.md') {
        console.error(`Invalid --schema: "${options.schema}" must be exactly "CLAUDE.md" or "AGENTS.md".`);
        process.exitCode = 1;
        return;
      }
      const rootDir = resolve(dir ?? process.cwd());
      try {
        const result = await initWiki(rootDir, { schemaFile: options.schema });
        for (const path of result.created) console.log(`created ${path}`);
        for (const path of result.skipped) console.log(`skipped ${path}`);
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  wiki
    .command('scan [dir]')
    .description("Print a wiki's kind, page count, reading path and link count")
    .option('--json', 'Print the full scan result as JSON')
    .action(async (dir: string | undefined, options: { json?: boolean }) => {
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const scan = await scanWiki(rootDir);
        if (options.json) {
          console.log(JSON.stringify(scan));
        } else {
          console.log(`kind: ${scan.kind}`);
          console.log(`pages: ${scan.pages.length}`);
          console.log(`links: ${scan.links.length}`);
          console.log(`reading path: ${scan.toc ? 'yes' : 'no'}`);
        }
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  wiki
    .command('nav [dir]')
    .description('Rewrite navigation footers to match the reading path')
    .option('--check', 'Report what would change without writing files')
    .action(async (dir: string | undefined, options: { check?: boolean }) => {
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const check = options.check ?? false;
        const result = await syncNav(rootDir, { check });
        for (const path of result.changed) console.log(`changed ${path}`);
        for (const path of result.missingFromToc) console.log(`missing-from-toc ${path}`);
        for (const path of result.missingFiles) console.log(`missing-file ${path}`);
        if ((check && result.changed.length > 0) || result.missingFromToc.length > 0 || result.missingFiles.length > 0) {
          process.exitCode = 1;
        }
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  wiki
    .command('lint [dir]')
    .description('Report broken links, orphans, reading-path problems, stale footers and more')
    .option('--json', 'Print findings as JSON')
    .option('--stale-days <n>', 'Days before a page with no recent update is reported stale (default 90)')
    .action(async (dir: string | undefined, options: { json?: boolean; staleDays?: string }) => {
      let staleDays: number | undefined;
      if (options.staleDays !== undefined) {
        const parsed = parseNonNegativeInt(options.staleDays, '--stale-days');
        if (parsed === null) {
          process.exitCode = 1;
          return;
        }
        staleDays = parsed;
      }
      const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
      if (rootDir === null) {
        process.exitCode = 1;
        return;
      }
      try {
        const findings = await lintWiki(rootDir, { staleDays });
        if (options.json) {
          console.log(JSON.stringify(findings));
        } else {
          for (const finding of findings) {
            const location = finding.line !== undefined ? `${finding.path}:${finding.line}` : finding.path;
            console.log(`${finding.severity} ${finding.code} ${location} ${finding.message}`);
          }
          console.log(`${findings.length} finding(s)`);
        }
        if (findings.some((f) => f.severity === 'error')) {
          process.exitCode = 1;
        }
      } catch (error) {
        printError(error);
        process.exitCode = 1;
      }
    });

  wiki
    .command('ingest-conversations <topic> [dir]')
    .description('Rank, condense and redact Claude Code sessions matching a topic into raw/conversations/')
    .option('--limit <n>', 'Maximum number of sessions to ingest', '20')
    .option('--since <date>', 'Only consider sessions with a message on or after this date (YYYY-MM-DD)')
    .option('--projects-root <dir>', "Folder of Claude Code project transcript folders (default: Claude Code's own)")
    .option('--dry-run', 'Rank and report without writing any file')
    .option('--json', 'Print the result as JSON')
    .action(
      async (
        topic: string,
        dir: string | undefined,
        options: { limit: string; since?: string; projectsRoot?: string; dryRun?: boolean; json?: boolean },
      ) => {
        const limit = parseNonNegativeInt(options.limit, '--limit');
        if (limit === null) {
          process.exitCode = 1;
          return;
        }
        if (options.since !== undefined && !SINCE_DATE_RE.test(options.since)) {
          console.error(`Invalid --since: "${options.since}" must be YYYY-MM-DD.`);
          process.exitCode = 1;
          return;
        }
        const rootDir = await resolveWikiRoot(resolve(dir ?? process.cwd()));
        if (rootDir === null) {
          process.exitCode = 1;
          return;
        }
        try {
          const result = await ingestConversations(rootDir, {
            topic,
            limit,
            since: options.since,
            projectsRoot: options.projectsRoot,
            dryRun: options.dryRun ?? false,
          });
          if (options.json) {
            console.log(JSON.stringify(result));
          } else {
            for (const candidate of result.ranked) {
              const date = candidate.lastTimestamp ? candidate.lastTimestamp.slice(0, 10) : 'undated';
              console.log(`${candidate.score} ${candidate.operatorMessages} ${date} ${candidate.sessionId}`);
            }
            for (const path of result.written) console.log(`written ${path}`);
            for (const refused of result.refused) {
              const sessionId = basename(refused.file).replace(/\.jsonl$/, '');
              console.log(`refused ${sessionId} ${refused.pattern}`);
            }
          }
          if (result.refused.length > 0) {
            process.exitCode = 1;
          }
        } catch (error) {
          printError(error);
          process.exitCode = 1;
        }
      },
    );

  configureWikiArtifactCommand(wiki);
}
