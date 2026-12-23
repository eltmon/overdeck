/** Size budget and required contents of the @overdeck/xbrief tarball (PAN-6949). */
export const MAX_PACKED_BYTES = 1024 * 1024;
export const MAX_UNPACKED_BYTES = 2 * 1024 * 1024;

export const REQUIRED_FILES = [
  'package.json',
  'README.md',
  'LICENSE',
  'bin/xbrief.mjs',
  'server.mjs',
  'model.mjs',
  'names.mjs',
  'fields.json',
  'dist/index.html',
  'dist/app.js',
  'dist/style.css',
  'dist/Geist.woff2',
  'dist/GeistMono.woff2',
  'dist/OFL-Geist.txt',
  'dist/OFL-GeistMono.txt',
  'dist/LICENSE-react',
  'dist/LICENSE-react-dom',
  'dist/LICENSE-lucide-react',
];

const kb = (bytes) => Math.round(bytes / 1024) + ' KB';

/** Checks an `npm pack --json` entry against the budget. A missing size fails. */
export function checkXbriefPackSize({ size, unpackedSize } = {}) {
  if (!Number.isFinite(size) || !Number.isFinite(unpackedSize))
    return { ok: false, message: '@overdeck/xbrief tarball size could not be measured' };
  return {
    ok: size <= MAX_PACKED_BYTES && unpackedSize <= MAX_UNPACKED_BYTES,
    message:
      '@overdeck/xbrief tarball ' + kb(size) + ' (limit ' + kb(MAX_PACKED_BYTES) + '), unpacked ' +
      kb(unpackedSize) + ' (limit ' + kb(MAX_UNPACKED_BYTES) + ')',
  };
}

/** The REQUIRED_FILES an `npm pack --json` entry does not list. */
export function findMissingPackFiles({ files = [] } = {}) {
  const present = new Set(files.map((entry) => entry.path));
  return REQUIRED_FILES.filter((path) => !present.has(path));
}
