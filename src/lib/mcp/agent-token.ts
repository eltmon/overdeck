/**
 * Agent MCP tokens (PAN-4927 W-TOK1, D-6/D-7/D-8). Reads the registry fresh
 * (never the snapshot) so CLI processes work. Mint at launch is W-INJ1's.
 *
 * Each managed agent or conversation (the owner) holds at most one active
 * `kind: 'token'` record that names it through `agentId`, `agentKind` and
 * `role`. Its plaintext lives only in
 * `<OVERDECK_HOME>/agent-tokens/<kind>/<id>/mcp-token` (mode 0600, PAN-5754 D-4),
 * outside the owner's state dir, so an isolated agent's sandbox can hide every
 * other owner's token by denying `agent-tokens/` and re-allowing its own. The
 * scopes come from `AGENT_TOKEN_SCOPES`, by default without `admin`, `forward`,
 * `read:settings` and `read:costs`.
 *
 * `ensureAgentMcpToken` and `ensureIsolationToken` are the only helpers that throw. The revoke helpers run
 * on stop paths, so they log one warning and resolve on any failure. Log lines
 * name the agent id and token id, never the token.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { removeOpenCodeServerPassword } from '../acp/opencode-server-auth.js';
import { agentCacheDir, agentTokenDir } from '../agent-isolation/paths.js';
import { getOverdeckHome } from '../paths.js';
import { foldAgentLedger } from '../github-quota/ledger.js';
import {
  createAccessToken,
  listAccessTokens,
  readActiveAccessTokenRecord,
  revokeAccessTokensMatching,
  type AccessTokenScope,
} from '../access-tokens.js';
import { getAgentDir, getAgentState } from '../agents/agent-state-read.js';
import { normalizeAgentId } from '../agents/identity.js';
import { removeAgentSecretsDir } from '../agents/state-dir-removal.js';
import type { Role } from '../agents/role.js';
import { removePullRequestWatchesForOwner } from '../overdeck/pull-request-watches.js';

export const AGENT_TOKEN_FILE = 'mcp-token';
export type AgentTokenRole = Role | 'conversation';

const OPERATE_SCOPES: readonly AccessTokenScope[] = ['read:events', 'read:state', 'read:conversations', 'tell', 'operate'];
const REVIEW_SCOPES: readonly AccessTokenScope[] = ['read:events', 'read:state', 'read:conversations', 'tell'];

/**
 * PAN-4927 D-8: scopes by role. By default an agent gets only what its job needs, so admin,
 * forward, read:settings and read:costs are not among them.
 */
export const AGENT_TOKEN_SCOPES: Readonly<Record<AgentTokenRole, readonly AccessTokenScope[]>> = {
  work: OPERATE_SCOPES,
  worker: OPERATE_SCOPES,
  plan: OPERATE_SCOPES,
  strike: OPERATE_SCOPES,
  sequencer: OPERATE_SCOPES,
  knowledge: OPERATE_SCOPES,
  flywheel: OPERATE_SCOPES,
  review: REVIEW_SCOPES,
  test: REVIEW_SCOPES,
  ship: REVIEW_SCOPES,
  conversation: ['read:events', 'read:state', 'read:conversations', 'tell', 'operate', 'approve'],
};

const TOKEN_FORMAT = /^odk_[0-9a-f]{64}$/;
const MAX_NAME_LENGTH = 200;

export interface AgentTokenOwner {
  agentId: string;
  agentKind: 'agent' | 'conversation';
  role: AgentTokenRole;
}

/** D-2: an agent owner's id is normalized (`PAN-1` → `agent-pan-1`); a conversation name is kept as is. */
function ownerId(agentId: string, agentKind: 'agent' | 'conversation'): string {
  return agentKind === 'agent' ? normalizeAgentId(agentId) : agentId;
}

/** PAN-5754 D-4: the owner id names one directory under `agent-tokens/<kind>/`; refuse anything else. */
function tokenDirSegment(id: string): string {
  if (!id || id === '.' || id === '..' || /[/\\\0]/.test(id)) throw new Error(`Invalid token owner id: ${JSON.stringify(id)}`);
  return id;
}

/** PAN-5754 D-4: `<home>/agent-tokens/<kind>/<id>/mcp-token`. W-INJ1 uses this to name the file in MCP configs. */
export function agentMcpTokenPathFor(owner: { agentId: string; agentKind: 'agent' | 'conversation' }): string {
  return join(agentTokenDir(owner.agentKind, tokenDirSegment(ownerId(owner.agentId, owner.agentKind))), AGENT_TOKEN_FILE);
}

async function unlinkIfPresent(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function readTokenFile(tokenFile: string): Promise<string | null> {
  try {
    const content = (await readFile(tokenFile, 'utf8')).trim();
    return TOKEN_FORMAT.test(content) ? content : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function sameScopes(granted: readonly string[], expected: readonly AccessTokenScope[]): boolean {
  const set = new Set(granted);
  return set.size === expected.length && expected.every((scope) => set.has(scope));
}

async function writeTokenFile(tokenFile: string, token: string): Promise<void> {
  await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const temp = `${tokenFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${token}\n`, { mode: 0o600 });
    await rename(temp, tokenFile);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** D-4/D-5: reuse or mint; writes the owner's `mcp-token` 0600. Throws on a corrupt registry or a mint that does not persist. */
export async function ensureAgentMcpToken(owner: AgentTokenOwner): Promise<{ tokenFile: string; tokenId: string }> {
  const agentId = ownerId(owner.agentId, owner.agentKind);
  const { agentKind, role } = owner;
  const scopes = AGENT_TOKEN_SCOPES[role];
  const tokenFile = agentMcpTokenPathFor({ agentId, agentKind });

  const existing = await readTokenFile(tokenFile);
  if (existing) {
    const record = await readActiveAccessTokenRecord(existing);
    if (record && record.kind === 'token' && record.agentId === agentId && record.agentKind === agentKind && record.role === role && sameScopes(record.scopes, scopes)) {
      return { tokenFile, tokenId: record.id };
    }
  }

  // D-5: another process can overwrite the registry between our write and the
  // next read (no cross-process lock), so check the mint landed and retry once.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await revokeAccessTokensMatching((record) => record.kind === 'token' && record.agentId === agentId && record.agentKind === agentKind);
    const { token, record } = await createAccessToken({
      name: `agent:${role}:${agentId}`.slice(0, MAX_NAME_LENGTH),
      kind: 'token',
      scopes: [...scopes],
      agentId,
      agentKind,
      role,
    });
    await writeTokenFile(tokenFile, token);
    if (await readActiveAccessTokenRecord(token)) return { tokenFile, tokenId: record.id };
    console.warn(`[agent-token] token ${record.id} for ${agentId} is missing from the registry after mint`);
  }
  throw new Error(`agent token for ${agentId} did not persist in the access-token registry`);
}

/**
 * PAN-5754 D-5: an isolated launch's token. Minted whatever the MCP switch says, because
 * hooks and the CLI authenticate with it. Any failure rethrows naming the agent, so the
 * launch fails closed (NFR-2) instead of starting with no credential of its own.
 */
export async function ensureIsolationToken(owner: AgentTokenOwner): Promise<{ tokenFile: string; tokenId: string }> {
  try {
    return await ensureAgentMcpToken(owner);
  } catch (error) {
    throw new Error(`agent isolation: token mint failed for ${owner.agentId}: ${(error as Error).message}`);
  }
}

/** Revoke every active token of the owner, unlink its token file (and the legacy `<dir>/mcp-token`), delete its `secrets/` directory (PAN-4941) and its OpenCode server password (PAN-6256), and remove its PR watches (PAN-4943). Never throws; returns the count revoked. */
export async function revokeAgentMcpTokens(agentId: string, opts: { agentKind?: 'agent' | 'conversation'; dir?: string } = {}): Promise<number> {
  const agentKind = opts.agentKind ?? 'agent';
  const id = ownerId(agentId, agentKind);
  try {
    const revoked = await revokeAccessTokensMatching((record) => record.kind === 'token' && record.agentId === id && record.agentKind === agentKind);
    await unlinkIfPresent(agentMcpTokenPathFor({ agentId: id, agentKind }));
    // C-1: a conversation's directory is never guessed; only the caller knows it.
    const dir = opts.dir ?? (agentKind === 'agent' ? getAgentDir(id) : undefined);
    if (dir !== undefined) {
      // PAN-5754 D-4: tokens minted before the move lived in the owner's state dir.
      await unlinkIfPresent(join(dir, AGENT_TOKEN_FILE));
      await removeAgentSecretsDir(dir);
      // PAN-6256: an OpenCode agent's server password is filed under its state dir's name.
      await removeOpenCodeServerPassword(getOverdeckHome(), basename(dir));
    }
    // PAN-5754: the owner's private package cache lives exactly as long as its token. PAN-6862: it
    // also holds the owner's GitHub quota ledger, so the last hour of that is kept.
    await foldAgentLedger({ kind: agentKind, id: tokenDirSegment(id) }, () =>
      rm(agentCacheDir(agentKind, tokenDirSegment(id)), { recursive: true, force: true }));
    // PAN-4943: a stopped agent watches nothing. Its own try/catch, so a
    // corrupt watch store never skips the token-file and secrets cleanup above.
    try {
      await removePullRequestWatchesForOwner({ agentId: id, agentKind });
    } catch (error) {
      console.warn(`[agent-token] PR watch cleanup failed for ${id}: ${(error as Error).message}`);
    }
    return revoked.length;
  } catch (error) {
    console.warn(`[agent-token] revoke failed for ${id}: ${(error as Error).message}`);
    return 0;
  }
}

/** D-12. Never throws. */
export async function revokeAgentMcpTokensForIssue(issueId: string): Promise<number> {
  const issue = issueId.toLowerCase();
  try {
    const owners = new Set<string>();
    for (const record of await listAccessTokens()) {
      if (record.revokedAt || record.agentKind !== 'agent' || record.agentId === undefined) continue;
      if (getAgentState(record.agentId)?.issueId?.toLowerCase() === issue) owners.add(record.agentId);
    }
    let count = 0;
    for (const agentId of owners) count += await revokeAgentMcpTokens(agentId);
    return count;
  } catch (error) {
    console.warn(`[agent-token] revoke failed for issue ${issueId}: ${(error as Error).message}`);
    return 0;
  }
}
