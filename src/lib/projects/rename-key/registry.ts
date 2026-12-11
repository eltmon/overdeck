/**
 * PAN-6230 FR-2 (NFR-2): the projects.yaml half of a key rename. `write()`
 * renames the entry's map key in place through the registry write door, so
 * comments and entry order survive; it appends the old key to the entry's
 * `former_keys` and pins `issue_prefix` when the prefix was derived from the
 * key (PRD decision 7, the derivation in src/lib/projects.ts
 * `key.toUpperCase().replace(/-/g, '')`). `restore()` writes the text read
 * before the change back through the same door. A write after an earlier
 * successful run (resume mode) changes nothing.
 */
import { join } from 'node:path';
import { isMap, isScalar, parseDocument, type Pair, type YAMLMap } from 'yaml';

import { updateProjectsConfigText } from '../../projects-config-write.js';
import { formerKeysOf } from '../former-keys.js';
import { ProjectKeyRenameError, type RenameKeyContext } from './types.js';

export interface RegistryRewrite {
  write(): Promise<void>;
  restore(): Promise<void>;
}

const FALLBACK = 'projects: {}\n';

function pairKey(pair: Pair): unknown {
  return isScalar(pair.key) ? pair.key.value : pair.key;
}

/** The issue prefix the registry derives for a project with no explicit prefix. */
export function derivedIssuePrefix(key: string): string {
  return key.toUpperCase().replace(/-/g, '');
}

/** The rewritten registry text, or null when the rename is already in it. */
export function renameRegistryKey(content: string, oldKey: string, newKey: string): string | null {
  const doc = parseDocument(content, { keepSourceTokens: true });
  const projects = doc.get('projects', true);
  if (!isMap(projects)) throw new ProjectKeyRenameError('not-found', 'projects.yaml has no projects mapping');
  const pairs = (projects as YAMLMap).items as Pair[];
  const oldPair = pairs.find((pair) => pairKey(pair) === oldKey);
  const newPair = pairs.find((pair) => pairKey(pair) === newKey);
  if (!oldPair) {
    if (newPair && isMap(newPair.value) && formerKeysOf((newPair.value as YAMLMap).toJSON()).includes(oldKey)) return null;
    throw new ProjectKeyRenameError('not-found', `no project is registered as "${oldKey}"`);
  }
  if (newPair) throw new ProjectKeyRenameError('conflict', `a project is already registered as "${newKey}"`);
  if (!isMap(oldPair.value)) throw new ProjectKeyRenameError('invalid', `the projects.yaml entry "${oldKey}" is not a mapping`);
  const entry = oldPair.value as YAMLMap;

  if (isScalar(oldPair.key)) oldPair.key.value = newKey;
  else oldPair.key = doc.createNode(newKey);

  const formerKeys = formerKeysOf(entry.toJSON());
  if (!formerKeys.includes(oldKey)) entry.set('former_keys', doc.createNode([...formerKeys, oldKey], { flow: true }));
  if (!entry.has('issue_prefix') && !entry.has('issue_prefixes')) entry.set('issue_prefix', derivedIssuePrefix(oldKey));
  return doc.toString();
}

export function registryRewrite(ctx: RenameKeyContext): RegistryRewrite {
  const path = join(ctx.overdeckHome, 'projects.yaml');
  let previous: string | null = null;
  return {
    async write() {
      await updateProjectsConfigText(path, FALLBACK, (content) => {
        const next = renameRegistryKey(content, ctx.oldKey, ctx.newKey);
        if (next === null) return { content, result: undefined };
        previous = content;
        return { content: next, result: undefined };
      });
    },
    async restore() {
      const text = previous;
      if (text === null) return;
      await updateProjectsConfigText(path, FALLBACK, () => ({ content: text, result: undefined }));
      previous = null;
    },
  };
}
