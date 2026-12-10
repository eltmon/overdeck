/**
 * Reads the bundle pointer of a project's .okf.yml (PAN-6403 D12). A leaf: it
 * imports only node:fs/promises and yaml, so the wiki viewer package can bundle it.
 */
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';

/** The `bundle:` value of a .okf.yml file, trimmed; null when the file is missing or has no bundle. */
export async function readOkfBundlePointer(okfYmlPath: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(okfYmlPath, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  const pointer: unknown = parseYaml(text);
  if (typeof pointer !== 'object' || pointer === null || Array.isArray(pointer)) return null;
  const bundle = (pointer as Record<string, unknown>).bundle;
  return typeof bundle === 'string' && bundle.trim() ? bundle.trim() : null;
}
