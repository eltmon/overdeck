/**
 * Resolve a built bundle's bare imports the way Node will at boot.
 *
 * Existence is not bootability. A bundle file can sit on disk in perfect shape
 * while the node_modules it will be loaded against is incomplete, and the only
 * symptom is `ERR_MODULE_NOT_FOUND` after the process has already replaced the
 * healthy one (PAN-3172 for the PTY supervisor, PAN-3264 for the dashboard
 * server). Probing from the bundle's own location turns that into a check a
 * caller can make *before* it launches or switches over.
 *
 * The source is tokenized with a real ES module parser, so only genuine static
 * imports, re-exports, and dynamic imports with a literal specifier are read.
 * A package name that merely appears inside a comment, a string, a template
 * literal, or a regex literal never counts (PAN-4541) — a prior regex-based
 * scanner treated a JSDoc example the same as a real import and blocked every
 * deploy until the comment was reworded.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { parse } from 'es-module-lexer';

/** Bare package specifiers — relative, absolute, and `node:` are always fine. */
const PACKAGE_SPECIFIER_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\/[^\s]*)?$/;

/**
 * Bare package specifiers the bundle imports but cannot resolve from its own
 * location. Empty means the artifact can start where it sits.
 *
 * Only a genuine module-not-found counts. A package that is present but whose
 * exports refuse the `require` condition still resolves under `import`, so it
 * must not be reported as missing.
 *
 * `staticOnly` reads only static imports and re-exports: what Node resolves
 * before the bundle runs. A dynamic import of an optional package (PAN-7119:
 * `import("playwright")` for artifact thumbnails, absent from published
 * installs) does not stop a boot, so a boot check must not count it.
 */
export function unresolvedBundleImports(scriptPath: string, options: { staticOnly?: boolean } = {}): string[] {
  const source = readFileSync(scriptPath, 'utf8');
  const requireFrom = createRequire(scriptPath);
  const missing = new Set<string>();

  const [imports] = parse(source);
  for (const record of imports) {
    // A glob is a template name that is only partly known (PAN-7813).
    if (record.type === 'dynamic' && record.glob) continue;
    const { specifier, type } = record;
    if (!specifier || !PACKAGE_SPECIFIER_PATTERN.test(specifier)) continue;
    // `export * from` has a type of its own.
    if (options.staticOnly && type !== 'static' && type !== 'reexport-star') continue;
    try {
      requireFrom.resolve(specifier);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') missing.add(specifier);
    }
  }

  return [...missing];
}
