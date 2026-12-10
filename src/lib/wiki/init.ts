import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { indexTemplate, logTemplate, schemaTemplate, tocTemplate } from './templates.js';

export interface InitResult {
  created: string[];
  skipped: string[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scaffold a wiki: raw/notes, raw/conversations, wiki, and the four top-level
 * files, never overwriting an existing file (FR-1, FR-11, D4).
 */
export async function initWiki(
  rootDir: string,
  opts?: { schemaFile?: 'CLAUDE.md' | 'AGENTS.md'; today?: string },
): Promise<InitResult> {
  const schemaFile = opts?.schemaFile ?? 'CLAUDE.md';
  const today = opts?.today ?? new Date().toISOString().slice(0, 10);

  await mkdir(join(rootDir, 'raw/notes'), { recursive: true });
  await mkdir(join(rootDir, 'raw/conversations'), { recursive: true });
  await mkdir(join(rootDir, 'wiki'), { recursive: true });

  const files: ReadonlyArray<{ path: string; content: string }> = [
    { path: 'index.md', content: indexTemplate() },
    { path: 'log.md', content: logTemplate(today) },
    { path: 'wiki/toc.md', content: tocTemplate() },
    { path: schemaFile, content: schemaTemplate() },
  ];

  const created: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const absPath = join(rootDir, file.path);
    if (await exists(absPath)) {
      skipped.push(file.path);
      continue;
    }
    await writeFile(absPath, file.content, 'utf8');
    created.push(file.path);
  }

  return { created, skipped };
}
