#!/usr/bin/env node
// PAN-4927 W-INT0 (FR-15): one Overdeck skill for every integration.
// PAN-6235 (FR-3): one Overdeck logo for every plugin that shows one, except grok-bot (PAN-6237).
// PAN-6238: the Antigravity CLI package gets the skill and the logo too.
// PAN-6244: the ChatGPT directory package gets the skill; it keeps its own 48×48 logo.
// Copies integrations/shared/SKILL.md to integrations/<platform>/skills/overdeck/SKILL.md
// and integrations/shared/logo.svg to integrations/<platform>/assets/logo.svg.
// --check writes nothing and exits 1 when a copy differs or is missing.
// --root <dir> runs against another repository root (tests).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SKILL_SOURCE = 'integrations/shared/SKILL.md';
const LOGO_SOURCE = 'integrations/shared/logo.svg';
const SKILL_PLATFORMS = ['hermes', 'openclaw', 'grok-build', 'grok-bot', 'claude-code', 'codex', 'antigravity', 'chatgpt'];
// grok-bot keeps its own plated logo: the grok.com form asks for a square logo on a
// background plate (PAN-6237). chatgpt keeps its own too: OpenAI needs a viewBox of at
// least 48×48 (PAN-6244).
const LOGO_PLATFORMS = ['claude-code', 'codex', 'grok-build', 'antigravity'];
const COPIES = [
  ...SKILL_PLATFORMS.map((p) => ({ source: SKILL_SOURCE, path: `integrations/${p}/skills/overdeck/SKILL.md` })),
  ...LOGO_PLATFORMS.map((p) => ({ source: LOGO_SOURCE, path: `integrations/${p}/assets/logo.svg` })),
];

function parseArgs(argv) {
  let check = false;
  let root;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--root') {
      i += 1;
      if (i >= argv.length) return null;
      root = argv[i];
    } else {
      return null;
    }
  }
  return { check, root };
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed) {
  console.error('usage: node integrations/shared/sync-skill.mjs [--check] [--root <dir>]');
  process.exitCode = 2;
} else {
  const root = parsed.root ?? fileURLToPath(new URL('../..', import.meta.url));

  const sources = new Map();
  for (const source of new Set(COPIES.map((c) => c.source))) {
    try {
      sources.set(source, await readFile(join(root, source)));
    } catch {
      console.error(`✗ missing ${source}`);
      process.exitCode = 1;
    }
  }

  if (process.exitCode !== 1) {
    const copies = await Promise.all(
      COPIES.map(async ({ source, path }) => {
        try {
          const copy = await readFile(join(root, path));
          return { source, path, copy };
        } catch (err) {
          if (err.code === 'ENOENT') return { source, path, copy: null };
          throw err;
        }
      })
    );

    if (parsed.check) {
      let drift = false;
      for (const { source, path, copy } of copies) {
        if (copy === null) {
          console.error(`✗ ${path} is missing`);
          drift = true;
        } else if (!copy.equals(sources.get(source))) {
          console.error(`✗ ${path} differs from ${source}`);
          drift = true;
        }
      }
      if (drift) {
        console.error('run: node integrations/shared/sync-skill.mjs');
        process.exitCode = 1;
      } else {
        console.log(`✓ ${COPIES.length} shared copies match integrations/shared/`);
      }
    } else {
      let updated = 0;
      for (const { source, path, copy } of copies) {
        const content = sources.get(source);
        if (copy === null || !copy.equals(content)) {
          const fullPath = join(root, path);
          await mkdir(dirname(fullPath), { recursive: true });
          await writeFile(fullPath, content);
          console.log(`updated ${path}`);
          updated += 1;
        }
      }
      console.log(`shared copies: ${updated} updated, ${COPIES.length - updated} unchanged`);
    }
  }
}
