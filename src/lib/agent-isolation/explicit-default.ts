/**
 * PAN-6196: write `agents.isolation.enabled` into config.yaml when it is absent, using the
 * code default, so Settings never shows an implicit value. Never changes a present value;
 * never throws — a missing directory, a YAML syntax error, a malformed block or an
 * unwritable file is logged in one line and skipped. A leaf module: it imports only
 * node:fs/promises, node:path, yaml, ../paths.js and ../model-presets/state.js, so `pan sync`
 * and `pan install` stay light — never ../config.js, ../settings.js or ../settings-api.js.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { AGENT_ISOLATION_DEFAULT_ENABLED } from '../config-yaml/schema-agent-isolation.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { getOverdeckHome } from '../paths.js';

export type SeedOutcome = 'written' | 'present' | 'skipped';

export interface SeedDeps {
  configPath?: string;
  log?: (line: string) => void;
}

/**
 * PAN-6196: write agents.isolation.enabled into config.yaml when it is absent, using the
 * code default, so Settings never shows an implicit value. Never changes a present value;
 * never throws.
 */
export async function ensureAgentIsolationEnabledExplicit(deps?: SeedDeps): Promise<SeedOutcome> {
  const configPath = deps?.configPath ?? join(getOverdeckHome(), 'config.yaml');
  const log = deps?.log ?? ((line: string) => console.log(line));

  let text = '';
  try {
    text = await readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log(`[overdeck] agents.isolation.enabled seed: could not read ${configPath} (${(err as NodeJS.ErrnoException).code ?? 'error'}), skipping`);
      return 'skipped';
    }
  }

  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    log(`[overdeck] agents.isolation.enabled seed: ${configPath} has a YAML syntax error, skipping`);
    return 'skipped';
  }

  const agents = doc.getIn(['agents']);
  if (agents !== undefined && agents !== null && !isMap(agents)) {
    log(`[overdeck] agents.isolation.enabled seed: ${configPath}'s agents block is not a mapping, skipping`);
    return 'skipped';
  }
  const isolation = doc.getIn(['agents', 'isolation']);
  if (isolation !== undefined && isolation !== null && !isMap(isolation)) {
    log(`[overdeck] agents.isolation.enabled seed: ${configPath}'s agents.isolation block is not a mapping, skipping`);
    return 'skipped';
  }

  if (doc.hasIn(['agents', 'isolation', 'enabled'])) return 'present';

  if (!isMap(agents)) doc.setIn(['agents'], doc.createNode({}));
  if (!isMap(doc.getIn(['agents', 'isolation']))) doc.setIn(['agents', 'isolation'], doc.createNode({}));
  doc.setIn(['agents', 'isolation', 'enabled'], AGENT_ISOLATION_DEFAULT_ENABLED);

  try {
    await writeFileAtomic(configPath, doc.toString({ lineWidth: 120 }), 0o600);
  } catch (err) {
    log(`[overdeck] agents.isolation.enabled seed: could not write ${configPath} (${(err as NodeJS.ErrnoException).code ?? 'error'}), skipping`);
    return 'skipped';
  }
  log(`[overdeck] agents.isolation.enabled: ${AGENT_ISOLATION_DEFAULT_ENABLED} written to ${configPath} (the code default)`);
  return 'written';
}
