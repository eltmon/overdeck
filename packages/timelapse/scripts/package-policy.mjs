/**
 * Size budget and required contents of the @overdeck/timelapse tarball
 * (PAN-6672). Imported by build-for-publish.mjs.
 */

export const MAX_PACKED_BYTES = 1 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 4 * 1024 * 1024;

export const REQUIRED_FILES = [
  'package.json',
  'README.md',
  'SCHEMA.md',
  'LICENSE',
  'bin/overdeck-timelapse.mjs',
  'dist/cli.js',
  'dist/timelapse.global.js',
  'dist/index.mjs',
  'dist/index.d.mts',
  'dist/node.mjs',
  'dist/node.d.mts',
];

const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);

/**
 * Checks an `npm pack --dry-run --json` entry against the budget. Never
 * throws. A size at the limit passes; a missing or non-numeric size fails
 * closed.
 */
export function checkTimelapsePackSize({ size, unpackedSize } = {}) {
  if (typeof size !== 'number' || !Number.isFinite(size) || typeof unpackedSize !== 'number' || !Number.isFinite(unpackedSize)) {
    return { ok: false, message: '@overdeck/timelapse tarball size could not be measured' };
  }
  const message =
    `@overdeck/timelapse tarball ${mb(size)} MB (limit ${mb(MAX_PACKED_BYTES)} MB), ` +
    `unpacked ${mb(unpackedSize)} MB (limit ${mb(MAX_UNPACKED_BYTES)} MB)`;
  return { ok: size <= MAX_PACKED_BYTES && unpackedSize <= MAX_UNPACKED_BYTES, message };
}

/**
 * Returns the REQUIRED_FILES entries absent from an `npm pack --json`
 * entry's `files[].path`. A missing `files` array returns every required
 * file.
 */
export function findMissingPackFiles({ files } = {}) {
  if (!Array.isArray(files)) return [...REQUIRED_FILES];
  const present = new Set(files.map((entry) => entry?.path));
  return REQUIRED_FILES.filter((path) => !present.has(path));
}
