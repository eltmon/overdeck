/** Deletes the R2 objects of one vault in pages (PAN-4297 WI-3). */

const PAGE = 1_000;
const PAGES_PER_CALL = 20;
/** How long a deleted account's vault keeps the mark that it is closed: longer than any running upload. */
export const CLOSED_MARK_MS = 60 * 60 * 1000;

/** Returns whether nothing is left under `prefix`. A large vault takes several calls. */
export async function wipeObjects(bucket: R2Bucket, prefix: string): Promise<boolean> {
  for (let page = 0; page < PAGES_PER_CALL; page++) {
    // Always the first page: what it listed is gone when the next one is read.
    const { objects } = await bucket.list({ prefix, limit: PAGE });
    if (objects.length === 0) return true;
    await bucket.delete(objects.map((object) => object.key));
  }
  return false;
}
