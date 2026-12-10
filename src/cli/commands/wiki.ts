import { basename, dirname, resolve } from 'node:path';

import type { Command } from 'commander';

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

/**
 * Registers `pan wiki init|scan|nav|lint` (WI-7a). `pan wiki ingest-conversations`
 * is added by WI-7b.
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
}
