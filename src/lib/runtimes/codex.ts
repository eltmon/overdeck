/**
 * Codex CLI runtime adapter (PAN-1574).
 *
 * Session model (D-7 external store): Codex writes rollout JSONL files to
 * $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<uuid>-<threadId>.jsonl
 * The thread-id is captured at spawn time and persisted at
 * ~/.overdeck/agents/<id>/codex-thread-id so later introspection calls
 * can locate the correct rollout file.
 *
 * Spawn, sendMessage, killAgent, getHeartbeat, getTokenUsage, and
 * getSessionCost are stubs in this bead — they throw NotImplementedError
 * and will be filled in by downstream beads (spawn-agent, send-message,
 * kill-agent, cost-parser, notify-heartbeat).
 *
 * Skill discovery checkpoint (Codex CLI 0.144.4, 2026-07-24): running
 * `codex debug prompt-input` with an isolated CODEX_HOME listed a probe skill
 * from `$CODEX_HOME/skills/<name>/SKILL.md`, confirming this is the supported
 * per-home discovery location.
 */

import { existsSync, readFileSync, statSync, writeFileSync, readdirSync, mkdirSync, chmodSync, copyFileSync, lstatSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { runtimeLaunchIsolation, wrapCommandWithIsolation } from '../agent-isolation/runtime-launch.js'
import { getManagedTmuxSocketName } from '../tmux.js';
import { basename, dirname, join, win32 } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { exec } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { codexAgentHome, codexAgentSessionsDir, codexDefaultHome, codexHome, codexSessionsRoot, extractThreadIdFromRollout, findLatestRollout, findRolloutPath } from './storage/codex.js'
import yaml from 'js-yaml'
import type {
  AgentRuntimeSync,
  HarnessBehavior,
  Heartbeat,
  TokenUsage,
  CostBreakdown,
  Session,
  SpawnConfig,
  Agent,
} from './types.js'
import { CODEX_BEHAVIOR } from './behavior.js'
import { syncCodexAuthCopy } from '../codex/auth-sync.js'
import { syncCodexSkillsIntoHome } from './codex-skills.js'
import { parse as parseToml } from '@iarna/toml'
import { codexHookStateToml, mergeCodexHookState, readCodexHookState } from '../codex/hook-trust.js'
import { tmuxCreateSession, tmuxKillSession, tmuxSessionExists } from './tmux-cli.js'
import { hostEndpoint } from './host-transport.js'
import { isRuntimeAgentAlive } from './runtime-liveness.js'
import { prepareHarnessLaunch } from '../harness-binary.js'
import { parseCodexSession } from '../cost-parsers/codex-parser.js'
import { appendSessionIdToHistory } from '../session-history.js'
import { resolveEffort } from '../agents/resolve-effort.js'


const execAsync = promisify(exec)

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function escapeTomlBasicString(value: string): string {
  // A control character, such as the end of a line in a token, would end the string and break the file.
  return value.replace(/[\\"\u0000-\u001f\u007f]/g, char =>
    char === '\\' || char === '"' ? `\\${char}` : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * PAN-8476: with a file that it cannot read, an older Codex ends and a newer one (0.180.0) goes on with its own
 * defaults, so without the sandbox and the permissions chosen here. Such a file is never written, and the launch fails.
 */
export function readableToml(text: string): string {
  try {
    parseToml(text)
    return text
  } catch (error) {
    // Only the first line, the reason with its row and column: the parser quotes the file after it, and that can hold a key.
    const reason = (error instanceof Error ? error.message : String(error)).split('\n', 1)[0]!.replace(/:$/, '')
    throw new Error(`Overdeck made a config.toml that Codex cannot read: ${reason}`)
  }
}

function hasImmutableNpxPackageSelector(args: string[] | undefined): boolean {
  const selector = args?.find(arg => !arg.startsWith('-'))
  if (!selector) return false
  return /^(?:@[^/]+\/[^@]+|[^@/][^@]*)@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(selector)
}

const CODEX_MCP_APPROVAL_MODES = new Set(['auto', 'prompt', 'writes', 'approve'])

export interface CodexMcpServerDef {
  type?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** PAN-5061: `type: 'http'` servers render `url` and an `http_headers` inline table. */
  url?: string
  headers?: Record<string, string>
  defaultToolsApprovalMode?: 'auto' | 'prompt' | 'writes' | 'approve'
}

function overdeckDir(): string {
  return join(homedir(), '.overdeck')
}

function agentsDir(): string {
  return join(overdeckDir(), 'agents')
}

function agentDirFor(agentId: string): string {
  return join(agentsDir(), agentId)
}

function appServerSocketPathFor(agentId: string): string {
  return join(overdeckDir(), 'sockets', `appserver-${agentId}.sock`)
}

function appServerTokenPathFor(agentId: string): string {
  return join(agentDirFor(agentId), 'appserver-token')
}

function threadIdPathFor(agentId: string): string {
  return join(agentDirFor(agentId), 'codex-thread-id')
}

function readAppServerToken(agentId: string): string | null {
  const tokenPath = appServerTokenPathFor(agentId)
  if (!existsSync(tokenPath)) return null
  try {
    return readFileSync(tokenPath, 'utf-8').trim() || null
  } catch {
    return null
  }
}

async function postAppServerInterrupt(agentId: string): Promise<void> {
  const socketPath = appServerSocketPathFor(agentId)
  const token = readAppServerToken(agentId)
  if (!existsSync(socketPath) || !token) return
  const payload = JSON.stringify({ op: 'interrupt' })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      req.destroy(new Error(`app-server interrupt timed out after 2000ms`))
      reject(new Error(`app-server interrupt timed out after 2000ms`))
    }, 2_000)
    const finishErr = (error: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    }
    const finishOk = () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve()
    }
    const req = httpRequest(
      {
        socketPath: hostEndpoint(socketPath),
        path: '/',
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-Overdeck-Bridge-Token': token,
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => {
          const status = res.statusCode ?? 0
          if (status >= 200 && status < 300) finishOk()
          else finishErr(new Error(`app-server interrupt returned HTTP ${status}`))
        })
      },
    )
    req.on('error', finishErr)
    req.write(payload)
    req.end()
  })
}

function codexTransport(): 'app-server' | 'tui' {
  return readCodexTransportFromConfig() === 'tui' ? 'tui' : 'app-server'
}

function readCodexTransportFromConfig(): unknown {
  const configs = [
    join(homedir(), '.overdeck', 'config.yaml'),
    ...projectConfigPaths(),
  ]
  for (let index = configs.length - 1; index >= 0; index -= 1) {
    const transport = readCodexTransportFromYaml(configs[index]!)
    if (transport === 'app-server' || transport === 'tui') return transport
  }
  return undefined
}

function projectConfigPaths(): string[] {
  let currentDir = process.cwd()
  while (true) {
    if (existsSync(join(currentDir, '.git'))) {
      return [join(currentDir, '.overdeck.yaml'), join(currentDir, '.pan.yaml')]
    }
    const parent = dirname(currentDir)
    if (parent === currentDir) return []
    currentDir = parent
  }
}

function readCodexTransportFromYaml(filePath: string): unknown {
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = yaml.load(readFileSync(filePath, 'utf-8')) as { codex?: { transport?: unknown } } | null
    return parsed?.codex?.transport
  } catch {
    return undefined
  }
}

/** Read the persisted Codex thread-id for session lookup. */
function readThreadId(agentId: string): string | null {
  const p = threadIdPathFor(agentId)
  if (!existsSync(p)) return null
  try {
    return readFileSync(p, 'utf-8').trim() || null
  } catch {
    return null
  }
}

/** Persist the thread-id after spawn so introspection can find the rollout file. */
export function writeThreadId(agentId: string, threadId: string): void {
  writeFileSync(threadIdPathFor(agentId), threadId, { mode: 0o600 })
}

/** Persist the thread-id and record the rollout path in the session index. */
export function recordCodexRolloutSession(agentId: string, threadId: string, rolloutPath: string): void {
  writeThreadId(agentId, threadId)
  appendSessionIdToHistory(agentId, threadId, 'capture', { harness: 'codex', path: rolloutPath })
}

const SPAWN_READY_TIMEOUT_MS = 60_000

class CodexSpawnTimeout extends Error {
  readonly code = 'CODEX_SPAWN_TIMEOUT' as const
  constructor(agentId: string) {
    super(`Codex agent ${agentId} did not start within ${SPAWN_READY_TIMEOUT_MS}ms`)
    this.name = 'CodexSpawnTimeout'
  }
}

/**
 * Options for seeding the per-agent Codex config.
 *   - trustedDir: pre-record `[projects."<dir>"] trust_level = "trusted"` so the
 *     interactive TUI skips its first-run "Decide how much autonomy" / folder-
 *     trust wizard. This is the exact artifact the wizard writes once accepted;
 *     a fresh per-agent CODEX_HOME has no entry, so without this the wizard
 *     fires on every conversation launch and blocks the pane.
 *   - approvalPolicy / sandboxMode: autonomy for interactive conversations,
 *     derived from the Overdeck yolo setting. Headless `codex exec` overrides
 *     these via -c/-s flags at launch, so the defaults here only matter for TUI.
 *
 * In addition to the config seeding, this copies the user's global Codex
 * credential (~/.codex/auth.json) into the per-agent CODEX_HOME. A fresh home
 * with no auth.json makes Codex render its blocking sign-in onboarding
 * ("Welcome to Codex … Sign in with ChatGPT … Press enter to continue") on
 * every launch — which never writes a rollout, so nothing surfaces in the
 * conversation view and the user is forced through the auth flow each time.
 * Seeding auth is the credential analog of seeding folder trust above.
 */
export interface InitCodexHomeOpts {
  trustedDir?: string
  model?: string
  effort: string
  approvalPolicy?: string
  sandboxMode?: string
  approvalsReviewer?: string
  /** PAN-5567: `[sandbox_workspace_write]`, which Codex applies only while the sandbox is `workspace-write`. */
  sandboxWorkspaceWrite?: { networkAccess: boolean; writableRoots: string[] }
  mcpServers?: Record<string, CodexMcpServerDef>
  /** Windows gets a copied sign-in, junctions and a sandbox setting of its own (test seam; defaults to this system). */
  platform?: NodeJS.Platform
}

/**
 * Create the per-agent CODEX_HOME directory layout:
 *   <codexHomeDir>/
 *     config.toml   — Codex settings (approval_policy, sandbox_mode, project
 *                     trust, notify hooks, hook trust carried forward and
 *                     inherited from ~/.codex/config.toml — PAN-6975)
 *     rules/        — Symlink to the user's global Codex execpolicy rules
 *     sessions/     — Codex writes rollout JSONL here
 *
 * A standard Windows user may make no symbolic link (PAN-8322), so there the
 * folders are junctions and auth.json is a copy that `codex/auth-sync.ts` keeps in step.
 */
export function initCodexHome(codexHomeDir: string, opts: InitCodexHomeOpts): void {
  const windows = (opts.platform ?? process.platform) === 'win32'
  const folderLink = windows ? 'junction' : 'dir'
  mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 })
  if (basename(codexHomeDir) === 'codex-home-v2') {
    // Keep transcript data in the established private root while using a new
    // config root that cannot discover historical codex-home/AGENTS.md.
    const persistentSessions = codexAgentSessionsDir(dirname(codexHomeDir))
    mkdirSync(persistentSessions, { recursive: true, mode: 0o700 })
    const sessionsLink = codexSessionsRoot(codexHomeDir)
    if (!existsSync(sessionsLink)) {
      symlinkSync(persistentSessions, sessionsLink, folderLink)
    }
  } else {
    mkdirSync(codexSessionsRoot(codexHomeDir), { recursive: true, mode: 0o700 })
  }

  const configPath = join(codexHomeDir, 'config.toml')
  // PAN-6975: read hook trust before the rewrite below replaces the file.
  const hookState = mergeCodexHookState(readCodexHookState(configPath), readCodexHookState(join(codexDefaultHome(), 'config.toml')))
  // Rewrite managed launch settings on resume so permission, effort, and context changes apply.
  {
    // Codex config keys are flat top-level scalars, NOT TOML table sections:
    // `model`/`approval_policy`/`sandbox_mode` are strings and `notify` is a
    // single argv array. model/provider is set at launch via the -m flag, so it
    // is omitted here. (Writing `[model]` as a table makes Codex fail config
    // load with "invalid type: map, expected a string in `model`".)
    const notifyHookPath = join(homedir(), '.overdeck', 'bin', 'codex-notify-hook')
    const lines = [
      '# Overdeck-managed Codex config — do not edit manually',
      '# model/provider set at launch via -m flag',
      '',
      `approval_policy = "${opts.approvalPolicy ?? 'never'}"`,
      `model_reasoning_effort = ${JSON.stringify(opts.effort)}`,
      ...((opts.model?.startsWith('gpt-6-') || opts.model?.startsWith('gpt-6.') || opts.model?.startsWith('gpt-5.6-')) ? [`model_context_window = ${opts.model.endsWith('[372k]') ? 372_000 : 272_000}`] : []),
    ]
    if (opts.sandboxMode) {
      lines.push(`sandbox_mode = "${opts.sandboxMode}"`)
    }
    if (opts.approvalsReviewer) {
      lines.push(`approvals_reviewer = "${opts.approvalsReviewer}"`)
    }
    if (existsSync(notifyHookPath)) {
      lines.push(`notify = ["node", "${escapeTomlBasicString(notifyHookPath)}"]`)
    }
    if (opts.sandboxWorkspaceWrite) {
      const roots = opts.sandboxWorkspaceWrite.writableRoots.map(root => `"${escapeTomlBasicString(root)}"`)
      lines.push('', '[sandbox_workspace_write]', `network_access = ${opts.sandboxWorkspaceWrite.networkAccess}`, `writable_roots = [${roots.join(', ')}]`)
    }
    const inProfile = opts.trustedDir !== undefined && win32.relative(homedir(), opts.trustedDir) === ''
    if (windows && opts.sandboxMode !== 'danger-full-access' && !inProfile) {
      // Without this Codex has no sandbox on Windows, turns workspace-write into read-only and asks
      // before every command. This mode needs no set-up and no administrator (PAN-8322 D-5).
      // In a conversation whose folder is the whole profile, this mode refuses every write there without a
      // question (codex 0.180.0, `apply_legacy_session_acl_rules`), so there Codex asks instead.
      lines.push('', '[windows]', 'sandbox = "unelevated"')
    }
    // PAN-2521: suppress Codex's blocking "Approaching rate limits — switch to
    // <cheaper model>?" TUI nudge. It renders a modal select prompt that freezes
    // the pane: an unattended pipeline agent can't answer it, stops emitting tool
    // calls, and the issue stalls (observed wedging a review pane). Pipeline agents
    // must run on their configured model, so the nudge is pure downside here.
    // `[notice] hide_rate_limit_model_nudge` is the Codex config knob that hides it
    // (equivalent to the prompt's "never show again" option).
    lines.push('', '[notice]', 'hide_rate_limit_model_nudge = true')
    if (opts.trustedDir) {
      // Pre-seed folder trust so the TUI skips its first-run autonomy wizard.
      // TOML basic-string key: escape backslashes and double-quotes in the path.
      const escaped = escapeTomlBasicString(opts.trustedDir)
      lines.push('', `[projects."${escaped}"]`, 'trust_level = "trusted"')
    }
    // PAN-6975: keep this home's hook trust across the rewrite and add the operator's from
    // ~/.codex/config.toml. Codex compares each hash, so a changed hook still shows as modified.
    lines.push(...codexHookStateToml(hookState))
    const inlineTable = (map: Record<string, string> | undefined) => Object.entries(map ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .map(([key, value]) => `"${escapeTomlBasicString(key)}" = "${escapeTomlBasicString(value)}"`)
    for (const [name, definition] of Object.entries(opts.mcpServers ?? {})) {
      const isStdio = definition.type === 'stdio' && typeof definition.command === 'string' && definition.command.length > 0
      const isHttp = definition.type === 'http' && typeof definition.url === 'string' && definition.url.length > 0
      if (!isStdio && !isHttp) {
        console.warn(`[codex] skipping MCP server "${name}" — only stdio command or http url servers are provisioned into codex config`)
        continue
      }
      if (isStdio && definition.command === 'npx' && !hasImmutableNpxPackageSelector(definition.args)) {
        console.warn(`[codex] skipping MCP server "${name}" — npx MCP packages must use an exact immutable version`)
        continue
      }

      const escapedName = escapeTomlBasicString(name)
      const sectionKey = /^[A-Za-z0-9_-]+$/.test(name) ? name : `"${escapedName}"`
      lines.push('', `[mcp_servers.${sectionKey}]`)
      if (isHttp) {
        lines.push(`url = "${escapeTomlBasicString(definition.url!)}"`)
        const headers = inlineTable(definition.headers)
        if (headers.length > 0) lines.push(`http_headers = { ${headers.join(', ')} }`)
      } else {
        lines.push(`command = "${escapeTomlBasicString(definition.command!)}"`)
        const args = definition.args?.filter((arg): arg is string => typeof arg === 'string') ?? []
        if (args.length > 0) {
          lines.push(`args = [${args.map(arg => `"${escapeTomlBasicString(arg)}"`).join(', ')}]`)
        }
        const env = inlineTable(definition.env)
        if (env.length > 0) lines.push(`env = { ${env.join(', ')} }`)
      }
      if (definition.defaultToolsApprovalMode !== undefined) {
        if (CODEX_MCP_APPROVAL_MODES.has(definition.defaultToolsApprovalMode)) {
          lines.push(`default_tools_approval_mode = "${definition.defaultToolsApprovalMode}"`)
        } else {
          console.warn(`[codex] MCP server "${name}" has an invalid defaultToolsApprovalMode "${definition.defaultToolsApprovalMode}" — omitting default_tools_approval_mode`)
        }
      }
    }
    lines.push('')
    writeFileSync(configPath, readableToml(lines.join('\n')), { mode: 0o600 })
  }

  // Seed auth so Codex skips its blocking sign-in onboarding on a fresh home.
  // PAN-2285: symlink the per-agent auth.json to the global ~/.codex/auth.json
  // instead of copying it. A copy forks the OAuth refresh-token family — OpenAI
  // rotates refresh tokens on every refresh, so once the global side rotates
  // (re-login or natural refresh) every stale per-agent copy is revoked and its
  // agent wedges forever in a 401 `token_invalidated` loop (PAN-2285/PAN-2639).
  // The codex CLI saves a refresh through a new file and a rename onto the target
  // of the symlink, so the global file is updated and the symlink survives: all
  // agents share one refresh chain and a global `codex login` heals everyone. On
  // Windows the file is a copy instead (`seedCodexAuthCopy`). Best-effort: if the user has never signed in
  // to Codex globally there is nothing to link, and onboarding will (correctly)
  // prompt for a real first-time login.
  const globalCodexHome = codexDefaultHome()
  const homeAuthPath = join(codexHomeDir, 'auth.json')
  const globalAuthPath = join(globalCodexHome, 'auth.json')
  if (windows) seedCodexAuthCopy(homeAuthPath, globalAuthPath)
  else seedCodexAuthSymlink(homeAuthPath, globalAuthPath)

  // Managed sessions use an isolated CODEX_HOME, so Codex would otherwise skip
  // the user's native execpolicy layer at ~/.codex/rules and ask again in every
  // agent home. Link the directory rather than copying it so rule amendments
  // accepted in one persistent session remain available to later sessions.
  seedCodexRulesSymlink(join(codexHomeDir, 'rules'), join(globalCodexHome, 'rules'), folderLink)

  // Skills are copied rather than linked: every managed CODEX_HOME remains
  // isolated, while `pan sync` updates the shared native skill tree.
  syncCodexSkillsIntoHome(
    join(homedir(), '.agents', 'skills'),
    join(codexHomeDir, 'skills'),
  )

}

/**
 * Point a per-agent CODEX_HOME/auth.json at the global ~/.codex/auth.json via a
 * symlink so every agent shares one OAuth refresh-token family (PAN-2285).
 *
 * Idempotent and migration-safe:
 *   - global auth.json missing        → do nothing (onboarding prompts, as before)
 *   - home auth.json already the right → nothing
 *     symlink to global
 *   - home auth.json a regular-file    → remove the stale disposable copy and
 *     copy or a wrong symlink            replace it with the symlink (this is the
 *                                        in-place migration for already-deployed
 *                                        homes; removing a per-agent copy loses
 *                                        nothing — the global file is the source
 *                                        of truth)
 *
 * Exported for unit testing over temp dirs. Privacy: a symlink's permissions
 * follow its target (the global file is 0600), so no chmod is needed here.
 */
function seedCodexAuthSymlink(homeAuthPath: string, globalAuthPath: string): void {
  if (!existsSync(globalAuthPath)) return

  // If the home path is already a symlink pointing at the global file, we're done.
  let currentLink: string | null = null
  try {
    if (lstatSync(homeAuthPath).isSymbolicLink()) {
      currentLink = readlinkSync(homeAuthPath)
    }
  } catch {
    currentLink = null
  }
  if (currentLink === globalAuthPath) return

  // Anything else present at homeAuthPath (a stale copy or a wrong symlink) is a
  // disposable per-agent artifact — remove it so we can install the symlink.
  try {
    if (existsSync(homeAuthPath) || currentLink !== null) {
      unlinkSync(homeAuthPath)
    }
  } catch {
    // If we cannot remove it, fall through: the symlink create below will throw
    // and we swallow it, leaving the existing file in place (no worse than today).
  }

  try {
    symlinkSync(globalAuthPath, homeAuthPath)
  } catch {
    // Best-effort: if the symlink cannot be created (permissions, race), leave the
    // home without auth.json — codex onboarding prompts, which is the safe default.
  }
}

/** Windows: bring the copy in step before Codex starts. Without a global sign-in the copy goes, so a sign-out counts. */
function seedCodexAuthCopy(homeAuthPath: string, globalAuthPath: string): void {
  if (existsSync(globalAuthPath)) {
    syncCodexAuthCopy(homeAuthPath, globalAuthPath)
    return
  }
  try {
    rmSync(homeAuthPath, { force: true })
  } catch {
    // Windows holds the file; the next start tries again.
  }
}

/**
 * Share user-approved Codex execpolicy rules with an isolated managed home.
 * Existing per-agent rule state is preserved rather than replaced: rules can
 * authorize out-of-sandbox execution, so Overdeck must never silently discard
 * or redirect a rule directory it did not create.
 */
function seedCodexRulesSymlink(homeRulesPath: string, globalRulesPath: string, folderLink: 'dir' | 'junction'): void {
  if (!existsSync(globalRulesPath)) return

  try {
    const homeRules = lstatSync(homeRulesPath)
    if (homeRules.isSymbolicLink() && readlinkSync(homeRulesPath) === globalRulesPath) return
    return
  } catch {
    // The managed home has no rules path yet; install the native user rule layer.
  }

  try {
    symlinkSync(globalRulesPath, homeRulesPath, folderLink)
  } catch {
    // Best-effort: without the link, Codex safely falls back to prompting.
  }
}

/**
 * Translate Overdeck's abstract sandbox mode token into a value the codex
 * CLI actually accepts. Overdeck config uses 'workspace' as its mode name
 * (see config-yaml.ts permission modes); codex only accepts read-only,
 * workspace-write, danger-full-access. Passing the abstract token raw made
 * `codex exec -s workspace` exit instantly with an invalid-value error, which
 * killed every codex work agent ~13s after spawn (PAN-1799).
 */
export function toCodexSandboxValue(mode: string | undefined): string {
  const valid = new Set(['read-only', 'workspace-write', 'danger-full-access'])
  if (mode && valid.has(mode)) return mode
  if (mode === 'read_only') return 'read-only'
  // 'workspace', undefined, and anything unrecognized → the safe writable default.
  return 'workspace-write'
}

/**
 * Poll $CODEX_HOME/sessions/**\/*.jsonl for a new rollout file.
 * Returns the rollout path once one appears, or null on timeout.
 * Prefers the user thread over subagent (guardian) rollouts so the captured
 * thread-id always identifies the main conversation (PAN-1805).
 */
export async function waitForCodexRollout(codexHomeDir: string, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rollout = findLatestRollout(codexHomeDir)
    if (rollout) return rollout
    await new Promise(r => setTimeout(r, 200))
  }
  return null
}

// ─── Sync runtime ─────────────────────────────────────────────────────────────

export class CodexRuntimeSync implements AgentRuntimeSync {
  readonly name = 'codex' as const

  getHarnessBehavior(): HarnessBehavior {
    return CODEX_BEHAVIOR
  }

  getSessionPath(agentId: string): string | null {
    const threadId = readThreadId(agentId)
    if (!threadId) return null
    // Use per-agent CODEX_HOME, not the global ~/.codex; each agent's rollouts
    // are written to ~/.overdeck/agents/<id>/codex-home/sessions/.
    return findRolloutPath(codexAgentHome(agentDirFor(agentId)), threadId)
  }

  getLastActivity(agentId: string): Date | null {
    const path = this.getSessionPath(agentId)
    if (!path) return null
    try {
      return statSync(path).mtime
    } catch {
      return null
    }
  }

  getHeartbeat(agentId: string): Heartbeat | null {
    // Tier 1: Fresh notify-written heartbeat (<60s old).
    const heartbeatPath = join(homedir(), '.overdeck', 'heartbeats', `${agentId}.json`)
    if (existsSync(heartbeatPath)) {
      try {
        const data = JSON.parse(readFileSync(heartbeatPath, 'utf-8')) as {
          timestamp?: string
          tool_name?: string
          last_action?: string
          thread_id?: string
        }
        if (data.timestamp) {
          const ts = new Date(data.timestamp)
          if (Date.now() - ts.getTime() < 60_000) {
            return {
              timestamp: ts,
              agentId,
              source: 'active-heartbeat',
              confidence: 'high',
              toolName: data.tool_name,
              lastAction: data.last_action,
            }
          }
        }
      } catch {
        // fall through
      }
    }

    // Tier 2: Rollout JSONL mtime.
    const lastActivity = this.getLastActivity(agentId)
    if (lastActivity) {
      return {
        timestamp: lastActivity,
        agentId,
        source: 'jsonl',
        confidence: 'medium',
      }
    }

    return null
  }

  getTokenUsage(agentId: string): TokenUsage | null {
    const path = this.getSessionPath(agentId)
    if (!path) return null
    const parsed = parseCodexSession(path)
    return parsed?.usage ?? null
  }

  getSessionCost(agentId: string): CostBreakdown | null {
    const path = this.getSessionPath(agentId)
    if (!path) return null
    const parsed = parseCodexSession(path)
    if (!parsed) return null
    return {
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      totalCost: parsed.cost_v2 ?? parsed.cost ?? 0,
      currency: 'USD',
    }
  }

  /**
   * Deliver a follow-up message to a running Codex agent via `codex exec resume`.
   * D-2 phase 1: one-shot exec-resume per orchestrator message (no app-server).
   *
   * Note: `codex exec resume` rejects -s; set sandbox via -c sandbox_mode=read-only.
   */
  async sendMessage(agentId: string, message: string): Promise<void> {
    const threadId = readThreadId(agentId)
    if (!threadId) {
      throw new Error(`Codex agent ${agentId}: no captured thread-id — cannot send message`)
    }
    const codexHomeDir = join(agentDirFor(agentId), 'codex-home-v2')
    const cmd = `CODEX_HOME=${shellQuote(codexHomeDir)} codex exec resume -c sandbox_mode=read-only ${shellQuote(threadId)} ${shellQuote(message)}`
    await execAsync(cmd)
  }

  /**
   * Kill a Codex agent via a SIGTERM→SIGKILL escalation ladder.
   *
   *   1. App-server transport: POST interrupt to the host socket. TUI transport:
   *      send Ctrl-C to the tmux pane.
   *   2. Wait up to 2s for the session to disappear.
   *   3. SIGTERM the codex process group via pkill.
   *   4. Wait up to 5s for the session to disappear.
   *   5. tmux kill-session (SIGKILL fallback).
   *
   * NEVER deletes rollout JSONL files under $CODEX_HOME/sessions/ — per the
   * JSONL-is-sacred rule.
   */
  async killAgent(agentId: string): Promise<void> {
    // Step 1: interrupt the running task. App-server has a structured
    // interrupt op; the C-c keystroke is only for the legacy TUI escape hatch.
    if (codexTransport() === 'app-server') {
      try {
        await postAppServerInterrupt(agentId)
      } catch {
        // Best effort: the SIGTERM ladder below still tears down the session.
      }
    } else {
      try {
        await execAsync(`tmux -L ${shellQuote(getManagedTmuxSocketName())} send-keys -t ${shellQuote(agentId)} C-c 2>/dev/null || true`)
      } catch {
        // ignore
      }
    }

    // Step 2: poll up to 2s.
    if (await pollUntilSessionGone(agentId, 2_000)) return

    // Step 3: SIGTERM the pane process group via tmux.
    // OVERDECK_AGENT_ID is an env var, not an argv argument, so pkill -f
    // won't match it. Instead, resolve the pane PID from tmux and kill the
    // process group directly.
    try {
      const { stdout } = await execAsync(
        `tmux -L ${shellQuote(getManagedTmuxSocketName())} list-panes -t ${shellQuote(agentId)} -F '#{pane_pid}' 2>/dev/null`
      )
      const pid = stdout.trim()
      if (pid) await execAsync(`kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true`)
    } catch {
      // ignore
    }

    // Step 4: poll up to 5s more (7s total).
    if (await pollUntilSessionGone(agentId, 5_000)) return

    // Step 5: SIGKILL via kill-session.
    if (await tmuxSessionExists(agentId)) {
      await tmuxKillSession(agentId)
    }
  }

  async spawnAgent(config: SpawnConfig & { codexHome?: string; codexSandboxMode?: string }): Promise<Agent> {
    const harnessLaunch = await prepareHarnessLaunch('codex', { model: config.model })
    const agentId = config.agentId

    // Per-agent CODEX_HOME: ~/.overdeck/agents/<id>/codex-home-v2
    const codexHomeDir = config.codexHome ?? join(homedir(), '.overdeck', 'agents', agentId, 'codex-home-v2')

    // PAN-5754 WI-29 (D-13): an isolated agent never runs danger-full-access.
    const { isolation } = await runtimeLaunchIsolation(config, 'codex', { bareCommand: true }) // PAN-6944: refuses a spanning issue
    const requestedSandbox = toCodexSandboxValue(config.codexSandboxMode)
    const sandbox = isolation && requestedSandbox === 'danger-full-access' ? 'workspace-write' : requestedSandbox

    // 1. Create the private CODEX_HOME structure (config + sessions; no AGENTS.md).
    initCodexHome(codexHomeDir, { effort: resolveEffort({ explicit: config.effort, model: config.model, harness: 'codex' }).effort, ...(isolation ? { sandboxMode: sandbox } : {}) })

    // 2. Build the codex exec command — shell-quote every interpolated value.
    const tokens: string[] = [shellQuote(harnessLaunch.binaryPath), 'exec']
    if (config.model) tokens.push('-m', shellQuote(config.model))
    tokens.push('-c', 'approval_policy=never')
    tokens.push('-s', shellQuote(sandbox))
    tokens.push('--skip-git-repo-check')
    if (config.prompt) tokens.push(shellQuote(config.prompt))

    const fullCmd = wrapCommandWithIsolation(`CODEX_HOME=${shellQuote(codexHomeDir)} ${tokens.join(' ')}`, isolation)

    // 3. Launch the tmux session on the overdeck socket.
    await tmuxCreateSession(agentId, config.workspace, fullCmd, {
      OVERDECK_AGENT_ID: agentId,
      CODEX_HOME: codexHomeDir,
    })

    // 4. Wait for the rollout JSONL to appear (readiness signal).
    const rolloutPath = await waitForCodexRollout(codexHomeDir, SPAWN_READY_TIMEOUT_MS)
    if (!rolloutPath) {
      throw new CodexSpawnTimeout(agentId)
    }

    // 5. Capture thread-id from the rollout filename and persist it.
    const threadId = extractThreadIdFromRollout(rolloutPath)
    if (threadId) {
      recordCodexRolloutSession(agentId, threadId, rolloutPath)
    }

    return {
      id: agentId,
      sessionId: threadId ?? 'unknown',
      runtime: 'codex',
      model: config.model ?? 'codex-4o',
      workspace: config.workspace,
      startedAt: new Date(),
    }
  }

  listSessions(_workspace?: string): Session[] {
    const sessions: Session[] = []
    const sessionsRoot = codexSessionsRoot(codexHome())
    if (!existsSync(sessionsRoot)) return sessions
    collectRollouts(sessionsRoot, sessions)
    return sessions
  }

  async isRunning(agentId: string): Promise<boolean> {
    return isRuntimeAgentAlive(agentId, this.name)
  }
}

async function pollUntilSessionGone(agentId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await tmuxSessionExists(agentId))) return true
    await new Promise(r => setTimeout(r, 100))
  }
  return false
}

function collectRollouts(dir: string, out: Session[]): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry)
    let isDir = false
    try {
      isDir = statSync(full).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      collectRollouts(full, out)
    } else if (entry.startsWith('rollout-') && entry.endsWith('.jsonl')) {
      // Use the canonical extractor so dashed UUIDs are handled correctly.
      const threadId = extractThreadIdFromRollout(full) ?? ''
      try {
        const mtime = statSync(full).mtime
        out.push({
          id: threadId,
          agentId: 'unknown',
          workspace: 'unknown',
          model: 'unknown',
          startedAt: mtime,
          lastActivity: mtime,
          tokenUsage: { inputTokens: 0, outputTokens: 0 },
        })
      } catch {
        // skip unreadable entries
      }
    }
  }
}

export function createCodexRuntime(): CodexRuntimeSync {
  return new CodexRuntimeSync()
}
