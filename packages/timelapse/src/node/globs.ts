/**
 * Path globs for excluding files from a timelapse.
 *
 * Supported syntax, matched against the whole `/`-separated repository path:
 * - `**` as a full segment matches any number of segments, including none
 *   (`**\/dist/**` matches both `dist/b.js` and `a/dist/b.js`);
 * - `*` matches any run of characters inside one segment;
 * - `?` matches one character inside one segment.
 * Every other character matches itself. A pattern without a leading `**\/`
 * is anchored at the repository root, so `*.map` matches only root files.
 */

/** D7: generated and vendored paths that are noise in a history view. */
export const DEFAULT_EXCLUDES: readonly string[] = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/.tmp/**',
  '**/*.min.js',
  '**/*.map',
];

const REGEX_SPECIALS = /[.+^${}()|[\]\\]/;

export function compileGlob(pattern: string): RegExp {
  let source = '';
  let i = 0;
  while (i < pattern.length) {
    const atSegmentStart = i === 0 || pattern[i - 1] === '/';
    if (pattern.startsWith('**', i) && atSegmentStart) {
      const next = pattern[i + 2];
      if (next === '/') {
        // "**/" — zero or more leading directories.
        source += '(?:.*/)?';
        i += 3;
        continue;
      }
      if (next === undefined) {
        // Trailing "**" — everything below this point.
        source += '.*';
        i += 2;
        continue;
      }
    }
    const char = pattern[i];
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (REGEX_SPECIALS.test(char)) source += `\\${char}`;
    else source += char;
    i += 1;
  }
  return new RegExp(`^${source}$`);
}

export function compileGlobs(patterns: readonly string[]): RegExp[] {
  return patterns.map(compileGlob);
}

export function isExcluded(path: string, regexes: readonly RegExp[]): boolean {
  return regexes.some((regex) => regex.test(path));
}
