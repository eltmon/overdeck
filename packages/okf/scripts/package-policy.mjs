/**
 * Size budget of the @overdeck/okf tarball (PAN-6403 NFR-3), in the style of
 * apps/desktop/scripts/package-policy.mjs. Imported by build-for-publish.mjs.
 */

export const MAX_PACKED_BYTES = 8 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 32 * 1024 * 1024;

const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);

/**
 * Checks an `npm pack --dry-run --json` entry against the budget. Never throws.
 * A size at the limit passes; a missing or non-numeric size fails closed.
 */
export function checkOkfPackSize({ size, unpackedSize } = {}) {
  if (typeof size !== 'number' || !Number.isFinite(size) || typeof unpackedSize !== 'number' || !Number.isFinite(unpackedSize)) {
    return { ok: false, message: '@overdeck/okf tarball size could not be measured' };
  }
  const message =
    `@overdeck/okf tarball ${mb(size)} MB (limit ${mb(MAX_PACKED_BYTES)} MB), ` +
    `unpacked ${mb(unpackedSize)} MB (limit ${mb(MAX_UNPACKED_BYTES)} MB)`;
  return { ok: size <= MAX_PACKED_BYTES && unpackedSize <= MAX_UNPACKED_BYTES, message };
}
