import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from '@iarna/toml'

const links = vi.hoisted(() => [] as Array<[target: string, type: unknown]>)
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    symlinkSync: (...args: Parameters<typeof actual.symlinkSync>) => {
      links.push([String(args[0]), args[2]])
      actual.symlinkSync(...args)
    },
  }
})

import { CodexRuntimeSync, writeThreadId, recordCodexRolloutSession, initCodexHome, readableToml, toCodexSandboxValue } from '../codex.js'
import { findRolloutPath, extractThreadIdFromRollout, findLatestRollout } from '../storage/codex.js'
import { readSessionIndex } from '../../session-history.js'
import { getGlobalRegistry, getRuntime, setGlobalRegistry, RuntimeRegistry } from '../index.js'
import { createClaudeCodeRuntime } from '../claude-code.js'
import { createCodexRuntime } from '../codex.js'
import { EFFORT_LEVELS } from '@overdeck/contracts'
import { resolveEffort } from '../../agents/resolve-effort.js'

function withFakeCodexHome(): { codexHome: string; agentsHome: string; sharedSkills: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'pan-codex-runtime-'))
  const codexHome = join(base, '.codex')
  const agentsHome = join(base, '.overdeck', 'agents')
  const sharedSkills = join(base, '.agents', 'skills')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(agentsHome, { recursive: true })
  const originalCodexHome = process.env['CODEX_HOME']
  const originalHome = process.env['HOME']
  process.env['CODEX_HOME'] = codexHome
  process.env['HOME'] = base
  return {
    codexHome,
    agentsHome,
    sharedSkills,
    cleanup: () => {
      if (originalCodexHome === undefined) {
        delete process.env['CODEX_HOME']
      } else {
        process.env['CODEX_HOME'] = originalCodexHome
      }
      if (originalHome === undefined) {
        delete process.env['HOME']
      } else {
        process.env['HOME'] = originalHome
      }
      rmSync(base, { recursive: true, force: true })
    },
  }
}

describe('CodexRuntimeSync — session path resolution', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>

  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  it('returns null when no thread-id file exists', () => {
    const rt = new CodexRuntimeSync()
    expect(rt.getSessionPath('agent-test-01')).toBeNull()
  })

  it('resolves the rollout JSONL by thread-id under the per-agent CODEX_HOME/sessions', () => {
    const threadId = 'abc1234567890def'
    // Build a realistic date-partitioned rollout tree in the per-agent CODEX_HOME.
    // getSessionPath now uses ~/.overdeck/agents/<id>/codex-home, not the global ~/.codex.
    const agentDir = join(ctx.agentsHome, 'agent-test-01')
    const perAgentCodexHome = join(agentDir, 'codex-home')
    const dayDir = join(perAgentCodexHome, 'sessions', '2025', '06', '01')
    mkdirSync(dayDir, { recursive: true })
    const rolloutPath = join(dayDir, `rollout-some-uuid-${threadId}.jsonl`)
    writeFileSync(rolloutPath, '{"type":"message"}\n')

    mkdirSync(agentDir, { recursive: true })
    writeThreadId('agent-test-01', threadId)

    const rt = new CodexRuntimeSync()
    expect(rt.getSessionPath('agent-test-01')).toBe(rolloutPath)
  })

  it('returns null when thread-id is present but no matching rollout exists', () => {
    const agentDir = join(ctx.agentsHome, 'agent-test-02')
    mkdirSync(agentDir, { recursive: true })
    writeThreadId('agent-test-02', 'no-such-thread')

    const rt = new CodexRuntimeSync()
    expect(rt.getSessionPath('agent-test-02')).toBeNull()
  })

  it('recordCodexRolloutSession writes both the thread-id file and the session index entry', () => {
    const threadId = 'record-rollout-thread'
    const agentDir = join(ctx.agentsHome, 'agent-test-03')
    mkdirSync(agentDir, { recursive: true })
    const dayDir = join(agentDir, 'codex-home', 'sessions', '2025', '06', '01')
    mkdirSync(dayDir, { recursive: true })
    const rolloutPath = join(dayDir, `rollout-some-uuid-${threadId}.jsonl`)
    writeFileSync(rolloutPath, '{"type":"message"}\n')

    recordCodexRolloutSession('agent-test-03', threadId, rolloutPath)

    const rt = new CodexRuntimeSync()
    expect(rt.getSessionPath('agent-test-03')).toBe(rolloutPath)
    expect(readSessionIndex('agent-test-03')).toEqual([
      expect.objectContaining({ sessionId: threadId, source: 'capture', harness: 'codex', path: rolloutPath }),
    ])
  })
})

describe('findRolloutPath', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>
  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  it('finds a rollout in a nested date tree', () => {
    const threadId = 'thread123'
    const dir = join(ctx.codexHome, 'sessions', '2025', '12', '31')
    mkdirSync(dir, { recursive: true })
    const rollout = join(dir, `rollout-uuid-${threadId}.jsonl`)
    writeFileSync(rollout, '')

    expect(findRolloutPath(ctx.codexHome, threadId)).toBe(rollout)
  })

  it('returns null when sessions directory does not exist', () => {
    expect(findRolloutPath(ctx.codexHome, 'missing')).toBeNull()
  })
})

describe('initCodexHome', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>
  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  it.each([
    ['gpt-6-astra', 'high', 272000, 'high'],
    ['gpt-6-sol', 'high', 272000, 'high'],
    ['gpt-6.1-sol', 'high', 272000, 'high'],
    ['gpt-6.1-terra', 'high', 272000, 'high'],
    ['gpt-6.3-astra', 'high', 272000, 'high'],
    ['gpt-6.2-astra', 'high', 272000, 'high'],
    ['gpt-6.2-sol', 'high', 272000, 'high'],
    ['gpt-6-rosalind', 'high', 272000, 'high'],
    ['gpt-6-astra-law', 'high', 272000, 'high'],
    ['gpt-6-luna', 'low', 272000, 'low'],
    ['gpt-5.6-sol', 'low', 272000, 'low'],
    ['gpt-5.6-terra[372k]', 'high', 372000, 'high'],
    ['gpt-5.6-luna', 'medium', 272000, 'medium'],
  ])('pins %s context and effort in the managed Codex home', (model, effort, window, expectedEffort) => {
    const codexDir = join(ctx.codexHome, 'explicit-policy')
    initCodexHome(codexDir, { model, effort })
    const config = readFileSync(join(codexDir, 'config.toml'), 'utf8')
    expect(config).toContain(`model_context_window = ${window}`)
    expect(config).toContain(`model_reasoning_effort = "${expectedEffort}"`)
  })

  it.each(EFFORT_LEVELS)('writes the resolved effort %s identically for gpt-5.6-sol (all levels supported)', (level) => {
    const codexDir = join(ctx.codexHome, `effort-gpt-5.6-sol-${level}`)
    const effort = resolveEffort({ explicit: level, model: 'gpt-5.6-sol', harness: 'codex' }).effort
    initCodexHome(codexDir, { model: 'gpt-5.6-sol', effort })
    const config = readFileSync(join(codexDir, 'config.toml'), 'utf8')
    expect(config).toContain(`model_reasoning_effort = "${level}"`)
  })

  it('creates sessions/ subdirectory', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-01')
    initCodexHome(codexDir, { effort: 'high' })
    const { existsSync: existsNode } = require('node:fs')
    expect(existsNode(join(codexDir, 'sessions'))).toBe(true)
  })

  it('preserves historical native instructions while opening a clean config home with the same transcripts', () => {
    const agent = join(ctx.codexHome, 'agent-context');
    const oldHome = join(agent, 'codex-home');
    const newHome = join(agent, 'codex-home-v2');
    mkdirSync(join(oldHome, 'sessions'), { recursive: true });
    writeFileSync(join(oldHome, 'AGENTS.md'), 'Historical user or generated content');
    writeFileSync(join(oldHome, 'sessions', 'retained.jsonl'), 'retained');
    initCodexHome(newHome, { effort: 'high' });
    expect(existsSync(join(newHome, 'AGENTS.md'))).toBe(false);
    expect(readFileSync(join(oldHome, 'AGENTS.md'), 'utf8')).toBe('Historical user or generated content');
    expect(readFileSync(join(newHome, 'sessions', 'retained.jsonl'), 'utf8')).toBe('retained');
  })

  it('writes config.toml with flat top-level Codex keys', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-02')
    initCodexHome(codexDir, { effort: 'high' })
    const { readFileSync: readNode } = require('node:fs')
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    // approval_policy is a flat top-level string, not an [approval] table.
    expect(config).toContain('approval_policy = "never"')
    // No TOML table sections for scalar keys — Codex deserializes these as scalars,
    // and a `[model]` table breaks config load with "invalid type: map, expected a
    // string in `model`" (PAN-1574 regression).
    expect(config).not.toMatch(/^\[(model|approval|notify)\]/m)
    // PAN-2521: suppress the blocking "Approaching rate limits — switch model?" TUI
    // nudge that freezes an unattended pipeline agent's pane.
    expect(config).toContain('[notice]')
    expect(config).toContain('hide_rate_limit_model_nudge = true')
    expect(config).not.toContain('[mcp_servers')
  })

  it('pre-seeds folder trust and autonomy so the TUI skips its first-run wizard', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-trust')
    initCodexHome(codexDir, {
      trustedDir: '/home/eltmon/Projects/overdeck',
      approvalPolicy: 'never',
      sandboxMode: 'danger-full-access',
      effort: 'high',
    })
    const { readFileSync: readNode } = require('node:fs')
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    expect(config).toContain('approval_policy = "never"')
    expect(config).toContain('sandbox_mode = "danger-full-access"')
    // The folder-trust entry is what the onboarding wizard persists; pre-writing
    // it suppresses the wizard on a fresh per-agent CODEX_HOME.
    expect(config).toContain('[projects."/home/eltmon/Projects/overdeck"]')
    expect(config).toContain('trust_level = "trusted"')
  })

  it('writes stdio MCP servers with escaped args, environment, and quoted names', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-mcp')
    initCodexHome(codexDir, {
      effort: 'high',
      mcpServers: {
        playwright: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@0.0.78'] },
        'quoted.server': {
          type: 'stdio',
          command: 'path\\to"command',
          args: ['arg\\with"quotes'],
          env: { 'API"KEY': 'value\\path' },
        },
      },
    })

    const { readFileSync: readNode } = require('node:fs')
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    expect(config).toContain('[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp@0.0.78"]')
    expect(config).toContain('[mcp_servers."quoted.server"]')
    expect(config).toContain('command = "path\\\\to\\"command"')
    expect(config).toContain('args = ["arg\\\\with\\"quotes"]')
    expect(config).toContain('env = { "API\\"KEY" = "value\\\\path" }')
  })

  it('omits unsupported MCP servers and warns with their name', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-mcp-unsupported')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    initCodexHome(codexDir, { effort: 'high', mcpServers: { remote: { type: 'http', command: 'proxy' } } })

    const { readFileSync: readNode } = require('node:fs')
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    expect(config).not.toContain('[mcp_servers')
    expect(warn).toHaveBeenCalledWith('[codex] skipping MCP server "remote" — only stdio command or http url servers are provisioned into codex config')
    warn.mockRestore()
  })

  it('writes http MCP servers with url and http_headers (PAN-5061)', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-mcp-http')
    initCodexHome(codexDir, {
      effort: 'high',
      mcpServers: {
        sentry: {
          type: 'http',
          url: 'https://mcp.sentry.dev/mcp',
          headers: { Authorization: 'Bearer tok"en', 'X-Org': 'acme' },
          defaultToolsApprovalMode: 'approve',
        },
        bare: { type: 'http', url: 'http://127.0.0.1:8080/mcp' },
      },
    })

    const { readFileSync: readNode } = require('node:fs')
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    expect(config).toContain(
      '[mcp_servers.sentry]\nurl = "https://mcp.sentry.dev/mcp"\n' +
        'http_headers = { "Authorization" = "Bearer tok\\"en", "X-Org" = "acme" }\n' +
        'default_tools_approval_mode = "approve"',
    )
    expect(config).toContain('[mcp_servers.bare]\nurl = "http://127.0.0.1:8080/mcp"\n')
    expect(config).not.toMatch(/\[mcp_servers\.bare\]\n[^[]*http_headers/)
    const parsed = parseToml(config) as { mcp_servers: Record<string, Record<string, unknown>> }
    expect(parsed.mcp_servers.sentry).toEqual({
      url: 'https://mcp.sentry.dev/mcp',
      http_headers: { Authorization: 'Bearer tok"en', 'X-Org': 'acme' },
      default_tools_approval_mode: 'approve',
    })
  })

  it('rejects mutable npx MCP package selectors', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-mcp-mutable')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    initCodexHome(codexDir, {
      effort: 'high',
      mcpServers: { playwright: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'] } },
    })

    const { readFileSync: readNode } = require('node:fs')
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    expect(config).not.toContain('[mcp_servers.playwright]')
    expect(warn).toHaveBeenCalledWith('[codex] skipping MCP server "playwright" — npx MCP packages must use an exact immutable version')
    warn.mockRestore()
  })

  it('symlinks auth.json to the global ~/.codex so all agents share one token family (PAN-2285)', () => {
    // The fake HOME is the test base; withFakeCodexHome() points CODEX_HOME at
    // <base>/.codex, which is also where homedir()/.codex resolves. Drop a fake
    // global credential there.
    const { writeFileSync: writeNode, readFileSync: readNode, existsSync: existsNode, lstatSync: lstatNode, realpathSync: realpathNode } = require('node:fs')
    const globalAuth = join(ctx.codexHome, 'auth.json')
    writeNode(globalAuth, '{"tokens":{"access_token":"global"}}')

    const codexDir = join(ctx.agentsHome, 'agent-init-auth')
    initCodexHome(codexDir, { effort: 'high' })

    const seeded = join(codexDir, 'auth.json')
    expect(existsNode(seeded)).toBe(true)
    // It is a symlink pointing at the global file, not a copy.
    expect(lstatNode(seeded).isSymbolicLink()).toBe(true)
    expect(realpathNode(seeded)).toBe(realpathNode(globalAuth))
    // Reading through the link yields the global token.
    expect(JSON.parse(readNode(seeded, 'utf8')).tokens.access_token).toBe('global')
  })

  it('migrates an existing stale regular-file auth.json copy to the symlink (PAN-2285/PAN-2639)', () => {
    const { writeFileSync: writeNode, readFileSync: readNode, mkdirSync: mkdirNode, lstatSync: lstatNode } = require('node:fs')
    const globalAuth = join(ctx.codexHome, 'auth.json')
    writeNode(globalAuth, '{"tokens":{"access_token":"global-fresh"}}')

    const codexDir = join(ctx.agentsHome, 'agent-init-auth-migrate')
    mkdirNode(codexDir, { recursive: true })
    // A pre-PAN-2285 deployed home has a stale regular-file copy (the revoked
    // token family that wedged the agent).
    writeNode(join(codexDir, 'auth.json'), '{"tokens":{"access_token":"home-stale-revoked"}}')

    initCodexHome(codexDir, { effort: 'high' }) // resume — must migrate the stale copy to the symlink

    const seeded = join(codexDir, 'auth.json')
    expect(lstatNode(seeded).isSymbolicLink()).toBe(true)
    // Now resolves to the fresh global token — the wedge is healed.
    expect(JSON.parse(readNode(seeded, 'utf8')).tokens.access_token).toBe('global-fresh')
  })

  it('leaves the home without auth.json when the global ~/.codex has none (onboarding prompts)', () => {
    const { existsSync: existsNode, rmSync: rmNode } = require('node:fs')
    // Ensure no global credential exists.
    rmNode(join(ctx.codexHome, 'auth.json'), { force: true })

    const codexDir = join(ctx.agentsHome, 'agent-init-auth-none')
    initCodexHome(codexDir, { effort: 'high' })

    expect(existsNode(join(codexDir, 'auth.json'))).toBe(false)
  })

  it('symlinks rules/ to the global Codex execpolicy layer', () => {
    const { lstatSync: lstatNode, realpathSync: realpathNode } = require('node:fs')
    const globalRules = join(ctx.codexHome, 'rules')
    mkdirSync(globalRules, { recursive: true })
    writeFileSync(join(globalRules, 'default.rules'), 'prefix_rule(pattern=["gh", "issue", "view"], decision="allow")\n')

    const codexDir = join(ctx.agentsHome, 'agent-init-rules')
    initCodexHome(codexDir, { effort: 'high' })

    const seeded = join(codexDir, 'rules')
    expect(lstatNode(seeded).isSymbolicLink()).toBe(true)
    expect(realpathNode(seeded)).toBe(realpathNode(globalRules))
  })

  it('preserves an existing per-agent rules directory', () => {
    const { lstatSync: lstatNode, readFileSync: readNode } = require('node:fs')
    const globalRules = join(ctx.codexHome, 'rules')
    mkdirSync(globalRules, { recursive: true })
    writeFileSync(join(globalRules, 'default.rules'), 'prefix_rule(pattern=["gh"], decision="allow")\n')

    const codexDir = join(ctx.agentsHome, 'agent-init-rules-existing')
    const agentRules = join(codexDir, 'rules')
    mkdirSync(agentRules, { recursive: true })
    writeFileSync(join(agentRules, 'local.rules'), 'prefix_rule(pattern=["git", "status"], decision="allow")\n')

    initCodexHome(codexDir, { effort: 'high' })

    expect(lstatNode(agentRules).isSymbolicLink()).toBe(false)
    expect(readNode(join(agentRules, 'local.rules'), 'utf8')).toContain('git", "status')
  })

  it('leaves rules/ absent when the global Codex rule layer does not exist', () => {
    const { existsSync: existsNode } = require('node:fs')
    const codexDir = join(ctx.agentsHome, 'agent-init-rules-none')

    initCodexHome(codexDir, { effort: 'high' })

    expect(existsNode(join(codexDir, 'rules'))).toBe(false)
  })

  it('copies every pan-sync Agent Skill into an isolated home without using legacy Codex skills', () => {
    mkdirSync(join(ctx.sharedSkills, 'alpha', 'scripts'), { recursive: true })
    mkdirSync(join(ctx.sharedSkills, 'beta'), { recursive: true })
    writeFileSync(join(ctx.sharedSkills, 'alpha', 'SKILL.md'), '# Alpha\n')
    writeFileSync(join(ctx.sharedSkills, 'alpha', 'scripts', 'run.sh'), 'exit 0\n')
    writeFileSync(join(ctx.sharedSkills, 'beta', 'SKILL.md'), '# Beta\n')
    const legacySkills = join(ctx.codexHome, 'skills', 'legacy-only')
    mkdirSync(legacySkills, { recursive: true })
    writeFileSync(join(legacySkills, 'SKILL.md'), '# Legacy\n')
    const codexDir = join(ctx.agentsHome, 'agent-init-skills')

    initCodexHome(codexDir, { effort: 'high' })

    const homeSkills = join(codexDir, 'skills')
    expect(lstatSync(homeSkills).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(homeSkills, 'alpha', 'SKILL.md'), 'utf8')).toBe('# Alpha\n')
    expect(readFileSync(join(homeSkills, 'alpha', 'scripts', 'run.sh'), 'utf8')).toBe('exit 0\n')
    expect(readFileSync(join(homeSkills, 'beta', 'SKILL.md'), 'utf8')).toBe('# Beta\n')
    expect(existsSync(join(homeSkills, 'legacy-only'))).toBe(false)
    expect(existsSync(join(codexDir, 'sessions'))).toBe(true)
    expect(lstatSync(join(codexDir, 'sessions')).isSymbolicLink()).toBe(false)
    expect(lstatSync(join(codexDir, 'config.toml')).isSymbolicLink()).toBe(false)
  })

  it('refreshes managed skills while preserving per-agent-only skill directories', () => {
    const globalSkill = join(ctx.sharedSkills, 'managed')
    mkdirSync(globalSkill, { recursive: true })
    writeFileSync(join(globalSkill, 'SKILL.md'), '# Version one\n')
    const codexDir = join(ctx.agentsHome, 'agent-init-skills-repeat')
    initCodexHome(codexDir, { effort: 'high' })

    const localOnly = join(codexDir, 'skills', 'local-only')
    mkdirSync(localOnly, { recursive: true })
    writeFileSync(join(localOnly, 'SKILL.md'), '# Local only\n')
    writeFileSync(join(globalSkill, 'SKILL.md'), '# Version two\n')

    initCodexHome(codexDir, { effort: 'high' })

    expect(readFileSync(join(codexDir, 'skills', 'managed', 'SKILL.md'), 'utf8')).toBe('# Version two\n')
    expect(readFileSync(join(localOnly, 'SKILL.md'), 'utf8')).toBe('# Local only\n')
  })

  it('silently skips skill seeding when the shared Agent Skills directory is missing', () => {
    const codexDir = join(ctx.agentsHome, 'agent-init-skills-none')

    expect(() => initCodexHome(codexDir, { effort: 'high' })).not.toThrow()
    expect(existsSync(join(codexDir, 'skills'))).toBe(false)
  })

  describe('on Windows (PAN-8322)', () => {
    const agentHome = () => join(ctx.agentsHome, 'conv-1', 'codex-home-v2')
    const signIn = (day: number) => JSON.stringify({
      tokens: { access_token: `a${day}`, id_token: `i${day}`, refresh_token: `r${day}`, account_id: 'one' },
      last_refresh: new Date(Date.UTC(2027, 0, day)).toISOString(),
    })
    const config = () => parseToml(readFileSync(join(agentHome(), 'config.toml'), 'utf-8')) as { windows?: unknown; notify?: unknown }
    beforeEach(() => { links.length = 0 })

    it('writes the sandbox of Windows', () => {
      initCodexHome(agentHome(), { effort: 'high', sandboxMode: 'workspace-write', platform: 'win32' })
      expect(config().windows).toEqual({ sandbox: 'unelevated' })
      initCodexHome(agentHome(), { effort: 'high', sandboxMode: 'danger-full-access', platform: 'win32' })
      expect(config()).not.toHaveProperty('windows')
      initCodexHome(agentHome(), { effort: 'high', sandboxMode: 'workspace-write', platform: 'linux' })
      expect(config()).not.toHaveProperty('windows')
    })

    it('writes paths with a space, an umlaut, quotes and backslashes that the parser reads back (PAN-8476)', () => {
      const folder = 'C:\\Users\\Jörg "J" Test\\new'
      initCodexHome(agentHome(), {
        effort: 'high', platform: 'win32', trustedDir: folder,
        sandboxWorkspaceWrite: { networkAccess: true, writableRoots: [folder] },
        mcpServers: { o: { type: 'stdio', command: `${folder}\\node.exe`, args: [folder], env: { HOME: folder } } },
      })
      expect(config()).toMatchObject({
        projects: { [folder]: { trust_level: 'trusted' } },
        sandbox_workspace_write: { writable_roots: [folder] },
        mcp_servers: { o: { command: `${folder}\\node.exe`, args: [folder], env: { HOME: folder } } },
      })
    })

    it('writes a value with line ends and other control characters so that the parser reads it back', () => {
      const env = { API_KEY: 'first\nsecond\r\u0001\u007f' }
      initCodexHome(agentHome(), { effort: 'high', mcpServers: { o: { type: 'stdio', command: 'node', env } } })
      expect(config()).toMatchObject({ mcp_servers: { o: { env } } })
    })

    it('refuses a text that the parser cannot read, and does not quote it', () => {
      const text = 'a = 1\nenv = { "API_KEY" = "private-value\n" }'
      const reason = () => { try { return readableToml(text) } catch (error) { return String(error) } }
      expect(reason()).toMatch(/config\.toml that Codex cannot read: .+ at row 2, col \d+/)
      expect(reason()).not.toContain('private-value')
      expect(readableToml('a = 1')).toBe('a = 1')
    })

    it('leaves the sandbox out when the folder is the whole profile', () => {
      const windowsIn = (trustedDir: string) => {
        initCodexHome(agentHome(), { effort: 'high', sandboxMode: 'workspace-write', trustedDir, platform: 'win32' })
        return config().windows
      }
      expect(windowsIn(homedir())).toBeUndefined()
      expect(windowsIn(join(homedir(), 'Projects'))).toEqual({ sandbox: 'unelevated' })
    })

    it('copies the sign-in and uses junctions on Windows', () => {
      const globalAuth = join(ctx.codexHome, 'auth.json')
      const copy = join(agentHome(), 'auth.json')
      mkdirSync(join(ctx.codexHome, 'rules'))
      writeFileSync(globalAuth, signIn(1))
      initCodexHome(agentHome(), { effort: 'high', platform: 'win32' })
      expect(links).toEqual([
        [join(ctx.agentsHome, 'conv-1', 'codex-home', 'sessions'), 'junction'],
        [join(ctx.codexHome, 'rules'), 'junction'],
      ])
      expect(lstatSync(copy).isFile()).toBe(true)
      expect(readFileSync(copy, 'utf-8')).toBe(signIn(1))

      // A refresh that only the copy has is kept; a sign-out counts for the next start.
      writeFileSync(copy, signIn(2))
      initCodexHome(agentHome(), { effort: 'high', platform: 'win32' })
      expect(readFileSync(globalAuth, 'utf-8')).toBe(signIn(2))
      rmSync(globalAuth)
      initCodexHome(agentHome(), { effort: 'high', platform: 'win32' })
      expect(existsSync(copy)).toBe(false)
    })

    it('keeps the symbolic links on Linux', () => {
      const globalAuth = join(ctx.codexHome, 'auth.json')
      mkdirSync(join(ctx.codexHome, 'rules'))
      writeFileSync(globalAuth, signIn(1))
      initCodexHome(agentHome(), { effort: 'high', platform: 'linux' })
      expect(links).toEqual([
        [join(ctx.agentsHome, 'conv-1', 'codex-home', 'sessions'), 'dir'],
        [globalAuth, undefined],
        [join(ctx.codexHome, 'rules'), 'dir'],
      ])
    })
  })

  it('is idempotent — a second init leaves the existing symlink in place (PAN-2285)', () => {
    const { writeFileSync: writeNode, lstatSync: lstatNode, realpathSync: realpathNode } = require('node:fs')
    const globalAuth = join(ctx.codexHome, 'auth.json')
    writeNode(globalAuth, '{"tokens":{"access_token":"global"}}')

    const codexDir = join(ctx.agentsHome, 'agent-init-auth-idem')
    initCodexHome(codexDir, { effort: 'high' })
    initCodexHome(codexDir, { effort: 'high' })

    const seeded = join(codexDir, 'auth.json')
    expect(lstatNode(seeded).isSymbolicLink()).toBe(true)
    expect(realpathNode(seeded)).toBe(realpathNode(globalAuth))
  })

  it('always rewrites config.toml so permission-mode changes apply on resume', () => {
    const codexDir = join(ctx.codexHome, 'agent-init-03')
    initCodexHome(codexDir, { effort: 'high' })
    const { writeFileSync: writeNode, readFileSync: readNode } = require('node:fs')
    writeNode(join(codexDir, 'config.toml'), 'custom-content')
    initCodexHome(codexDir, { effort: 'high', approvalPolicy: 'explicit' }) // second call — should overwrite with new policy
    const config = readNode(join(codexDir, 'config.toml'), 'utf8')
    expect(config).not.toBe('custom-content')
    expect(config).toContain('approval_policy = "explicit"')
  })

  // PAN-6975: hook trust must survive the rewrite, and the operator's own trust is inherited.
  describe('hook trust', () => {
    const projectHook = '/repo/.codex/hooks.json:post_tool_use:0:0'
    const stopHook = '/repo/.codex/hooks.json:stop:0:0'
    const hookState = (codexDir: string) =>
      ((parseToml(readFileSync(join(codexDir, 'config.toml'), 'utf8')) as { hooks?: { state?: Record<string, unknown> } }).hooks?.state ?? {})

    it('keeps the hook trust an earlier launch of this home recorded', () => {
      const codexDir = join(ctx.agentsHome, 'agent-hooks-keep', 'codex-home-v2')
      initCodexHome(codexDir, { effort: 'high' })
      writeFileSync(join(codexDir, 'config.toml'), [
        readFileSync(join(codexDir, 'config.toml'), 'utf8'),
        `[hooks.state."${projectHook}"]`,
        'enabled = false',
        'trusted_hash = "sha256:agent"',
        '',
      ].join('\n'))

      initCodexHome(codexDir, { effort: 'high', approvalPolicy: 'explicit' })

      expect(hookState(codexDir)).toEqual({ [projectHook]: { enabled: false, trusted_hash: 'sha256:agent' } })
    })

    it("copies the operator's hook trust from ~/.codex/config.toml, and the operator's entry wins on a shared hook", () => {
      writeFileSync(join(ctx.codexHome, 'config.toml'), [
        'model = "gpt-5"',
        `[hooks.state."${projectHook}"]`,
        'trusted_hash = "sha256:operator-old"',
        `[hooks.state."${stopHook}"]`,
        'enabled = true',
        'trusted_hash = "sha256:operator-stop"',
        'unknown_field = "not copied"',
        '',
      ].join('\n'))
      const codexDir = join(ctx.agentsHome, 'agent-hooks-inherit', 'codex-home-v2')
      initCodexHome(codexDir, { effort: 'high' })
      expect(hookState(codexDir)).toEqual({
        [projectHook]: { trusted_hash: 'sha256:operator-old' },
        [stopHook]: { enabled: true, trusted_hash: 'sha256:operator-stop' },
      })

      const nativeHook = '/repo/.codex/hooks.json:pre_tool_use:0:0'
      writeFileSync(join(codexDir, 'config.toml'), [
        readFileSync(join(codexDir, 'config.toml'), 'utf8').replace('sha256:operator-old', 'sha256:agent-stale'),
        `[hooks.state."${nativeHook}"]`,
        'trusted_hash = "sha256:native"',
        '',
      ].join('\n'))
      initCodexHome(codexDir, { effort: 'high' })
      expect(hookState(codexDir)[projectHook]).toEqual({ trusted_hash: 'sha256:operator-old' })
      expect(hookState(codexDir)[nativeHook]).toEqual({ trusted_hash: 'sha256:native' })
    })

    it('creates no hook trust the operator never recorded, and ignores an unparseable operator config', () => {
      writeFileSync(join(ctx.codexHome, 'config.toml'), 'this is = = not toml')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const codexDir = join(ctx.agentsHome, 'agent-hooks-none', 'codex-home-v2')
      expect(() => initCodexHome(codexDir, { effort: 'high' })).not.toThrow()
      warn.mockRestore()
      const config = readFileSync(join(codexDir, 'config.toml'), 'utf8')
      expect(config).not.toContain('hooks.state')
      expect(hookState(codexDir)).toEqual({})
    })
  })
})

describe('extractThreadIdFromRollout', () => {
  it('extracts the full trailing session UUID (not just the last segment)', () => {
    // Real codex format: rollout-<timestamp>-<uuid>.jsonl. The id is the whole
    // UUID; returning only the last hyphen group breaks resume + lookups.
    expect(
      extractThreadIdFromRollout(
        '/path/sessions/2026/06/09/rollout-2026-06-09T01-47-53-019eaaec-4dfa-7ab1-90ba-9104d16534d1.jsonl',
      ),
    ).toBe('019eaaec-4dfa-7ab1-90ba-9104d16534d1')
  })

  it('returns null when there is no trailing UUID', () => {
    expect(extractThreadIdFromRollout('/path/notarollout.jsonl')).toBeNull()
    expect(extractThreadIdFromRollout('/path/rollout-uuid-abc123.jsonl')).toBeNull()
  })
})

describe('findLatestRollout', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>
  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  it('returns the most-recently-modified rollout across nested day dirs', () => {
    const home = join(ctx.agentsHome, 'conv-x', 'codex-home')
    const older = join(home, 'sessions', '2026', '06', '08')
    const newer = join(home, 'sessions', '2026', '06', '09')
    mkdirSync(older, { recursive: true })
    mkdirSync(newer, { recursive: true })
    const oldPath = join(older, 'rollout-2026-06-08T10-00-00-019eaaaa-1111-2222-3333-444444444444.jsonl')
    const newPath = join(newer, 'rollout-2026-06-09T10-00-00-019eaabb-5555-6666-7777-888888888888.jsonl')
    writeFileSync(oldPath, '{}')
    writeFileSync(newPath, '{}')
    // Force the newer file to have a later mtime regardless of write order.
    const { utimesSync } = require('node:fs')
    utimesSync(oldPath, new Date(1000), new Date(1000))
    utimesSync(newPath, new Date(2000), new Date(2000))

    expect(findLatestRollout(home)).toBe(newPath)
  })

  it('returns null when there are no rollouts', () => {
    const home = join(ctx.agentsHome, 'conv-empty', 'codex-home')
    mkdirSync(join(home, 'sessions'), { recursive: true })
    expect(findLatestRollout(home)).toBeNull()
  })

  it('skips newer subagent (guardian) rollouts in favor of the user thread (PAN-1805)', () => {
    const home = join(ctx.agentsHome, 'agent-x', 'codex-home')
    const day = join(home, 'sessions', '2026', '06', '12')
    mkdirSync(day, { recursive: true })
    const userPath = join(day, 'rollout-2026-06-12T11-19-17-019ebc6a-8368-7263-8dae-fbd31fc6025c.jsonl')
    const guardianPath = join(day, 'rollout-2026-06-12T11-19-57-019ebc6b-1fcb-7711-a3b2-52a7c5f00ea1.jsonl')
    writeFileSync(userPath, JSON.stringify({ type: 'session_meta', payload: { thread_source: 'user' } }) + '\n')
    writeFileSync(guardianPath, JSON.stringify({ type: 'session_meta', payload: { thread_source: 'subagent', source: { subagent: { other: 'guardian' } } } }) + '\n')
    const { utimesSync } = require('node:fs')
    // The guardian thread interleaves writes with the main thread and is the
    // most recently modified here — it must still lose to the user thread.
    utimesSync(userPath, new Date(1000), new Date(1000))
    utimesSync(guardianPath, new Date(2000), new Date(2000))

    expect(findLatestRollout(home)).toBe(userPath)
  })

  it('falls back to a subagent rollout when no user thread exists', () => {
    const home = join(ctx.agentsHome, 'agent-y', 'codex-home')
    const day = join(home, 'sessions', '2026', '06', '12')
    mkdirSync(day, { recursive: true })
    const guardianPath = join(day, 'rollout-2026-06-12T11-19-57-019ebc6b-1fcb-7711-a3b2-52a7c5f00ea2.jsonl')
    writeFileSync(guardianPath, JSON.stringify({ type: 'session_meta', payload: { thread_source: 'subagent' } }) + '\n')

    expect(findLatestRollout(home)).toBe(guardianPath)
  })
})

describe('CodexRuntimeSync.killAgent — JSONL-is-sacred', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>

  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  it('does not delete the rollout JSONL during a kill (JSONL-is-sacred)', async () => {
    const threadId = 'killtest123'
    const dayDir = join(ctx.codexHome, 'sessions', '2025', '06', '01')
    mkdirSync(dayDir, { recursive: true })
    const rolloutPath = join(dayDir, `rollout-uuid-${threadId}.jsonl`)
    writeFileSync(rolloutPath, '{"type":"task_started"}\n')

    const agentDir = join(ctx.agentsHome, 'agent-kill-01')
    mkdirSync(agentDir, { recursive: true })
    writeThreadId('agent-kill-01', threadId)

    const rt = new CodexRuntimeSync()
    // killAgent with a non-existent session should complete without throwing.
    // (No real tmux session to kill in unit test — it will no-op the ladder.)
    await expect(rt.killAgent('agent-kill-01')).resolves.not.toThrow()

    // Rollout JSONL must still exist after kill.
    const { existsSync: existsSyncNode } = await import('node:fs')
    expect(existsSyncNode(rolloutPath)).toBe(true)
  })
})

describe('CodexRuntimeSync.getHeartbeat — 3-tier ladder', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>

  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  it('tier 1: returns high-confidence heartbeat from a fresh heartbeat.json (<60s)', () => {
    const agentId = 'agent-hb-01'
    const heartbeatDir = join(ctx.agentsHome, '..', 'heartbeats')
    mkdirSync(heartbeatDir, { recursive: true })
    const heartbeatPath = join(heartbeatDir, `${agentId}.json`)
    const now = new Date().toISOString()
    writeFileSync(heartbeatPath, JSON.stringify({ timestamp: now, tool_name: 'Bash', last_action: 'ran tests' }))

    const rt = new CodexRuntimeSync()
    const hb = rt.getHeartbeat(agentId)
    expect(hb).not.toBeNull()
    expect(hb!.source).toBe('active-heartbeat')
    expect(hb!.confidence).toBe('high')
    expect(hb!.toolName).toBe('Bash')
  })

  it('tier 1: ignores a stale heartbeat.json (>60s old) and falls through', () => {
    const agentId = 'agent-hb-stale'
    const heartbeatDir = join(ctx.agentsHome, '..', 'heartbeats')
    mkdirSync(heartbeatDir, { recursive: true })
    const heartbeatPath = join(heartbeatDir, `${agentId}.json`)
    const old = new Date(Date.now() - 120_000).toISOString()
    writeFileSync(heartbeatPath, JSON.stringify({ timestamp: old }))

    // No rollout and no tmux session — should fall through to null.
    const rt = new CodexRuntimeSync()
    const hb = rt.getHeartbeat(agentId)
    // tier 2 and tier 3 also absent — expect null
    expect(hb).toBeNull()
  })

  it('tier 2: returns medium-confidence heartbeat from rollout mtime when heartbeat.json absent', () => {
    const agentId = 'agent-hb-02'
    const threadId = 'hbthread123'
    // Rollout must be in the per-agent CODEX_HOME, not the global ~/.codex
    const agentDir = join(ctx.agentsHome, agentId)
    const perAgentCodexHome = join(agentDir, 'codex-home')
    const dayDir = join(perAgentCodexHome, 'sessions', '2025', '06', '01')
    mkdirSync(dayDir, { recursive: true })
    const rolloutPath = join(dayDir, `rollout-uuid-${threadId}.jsonl`)
    writeFileSync(rolloutPath, '{"type":"token_count"}\n')

    mkdirSync(agentDir, { recursive: true })
    writeThreadId(agentId, threadId)

    const rt = new CodexRuntimeSync()
    const hb = rt.getHeartbeat(agentId)
    expect(hb).not.toBeNull()
    expect(hb!.source).toBe('jsonl')
    expect(hb!.confidence).toBe('medium')
  })

  it('tier 3: returns null when all tiers are absent', () => {
    const rt = new CodexRuntimeSync()
    expect(rt.getHeartbeat('agent-hb-missing')).toBeNull()
  })
})

describe('CodexRuntimeSync.getTokenUsage + getSessionCost', () => {
  let ctx: ReturnType<typeof withFakeCodexHome>

  beforeEach(() => { ctx = withFakeCodexHome() })
  afterEach(() => ctx.cleanup())

  function seedFixtureRollout(agentId: string, threadId: string): string {
    // Rollout must be in the per-agent CODEX_HOME (not global ~/.codex) to
    // match the fixed getSessionPath which uses join(agentDirFor(id), 'codex-home').
    const agentDir = join(ctx.agentsHome, agentId)
    const perAgentCodexHome = join(agentDir, 'codex-home')
    const dayDir = join(perAgentCodexHome, 'sessions', '2025', '06', '01')
    mkdirSync(dayDir, { recursive: true })
    const rolloutPath = join(dayDir, `rollout-uuid-${threadId}.jsonl`)
    // Minimal token_count fixture matching the codex rollout format.
    const lines = [
      JSON.stringify({ type: 'task_started', model: 'codex-4o', task: 'test task', thread_id: threadId, timestamp: '2025-06-01T10:00:00Z' }),
      JSON.stringify({ type: 'token_count', info: { total_token_usage: { input: 100, cached_input: 20, output: 30, reasoning_output: 0, total: 130 }, last_token_usage: { input: 100, cached_input: 20, output: 30, total: 130 } }, timestamp: '2025-06-01T10:00:05Z' }),
    ]
    writeFileSync(rolloutPath, lines.join('\n') + '\n')
    mkdirSync(agentDir, { recursive: true })
    writeThreadId(agentId, threadId)
    return rolloutPath
  }

  it('getTokenUsage returns null when no thread-id exists', () => {
    const rt = new CodexRuntimeSync()
    expect(rt.getTokenUsage('agent-tu-missing')).toBeNull()
  })

  it('getTokenUsage reads input/output token counts from the rollout fixture', () => {
    seedFixtureRollout('agent-tu-01', 'tuthread001')
    const rt = new CodexRuntimeSync()
    const usage = rt.getTokenUsage('agent-tu-01')
    expect(usage).not.toBeNull()
    expect(usage!.inputTokens).toBeGreaterThan(0)
    expect(usage!.outputTokens).toBeGreaterThan(0)
  })

  it('getSessionCost returns null when no thread-id exists', () => {
    const rt = new CodexRuntimeSync()
    expect(rt.getSessionCost('agent-cost-missing')).toBeNull()
  })

  it('getSessionCost returns a CostBreakdown with totalCost >= 0', () => {
    seedFixtureRollout('agent-cost-01', 'costthread001')
    const rt = new CodexRuntimeSync()
    const cost = rt.getSessionCost('agent-cost-01')
    expect(cost).not.toBeNull()
    expect(typeof cost!.totalCost).toBe('number')
    expect(cost!.totalCost).toBeGreaterThanOrEqual(0)
    expect(cost!.currency).toBe('USD')
  })
})

describe('getRuntimeForAgent — codex dispatch', () => {
  it('returns the Codex runtime for an agent whose state has harness=codex', () => {
    const registry = new RuntimeRegistry()
    registry.register(createClaudeCodeRuntime())
    registry.register(createCodexRuntime())
    setGlobalRegistry(registry)

    // The registry dispatches by harness from agent state. We verify the
    // codex runtime is reachable via getRuntime — the getRuntimeForAgent path
    // requires a real agent state file which is integration-tested elsewhere.
    const rt = getRuntime('codex')
    expect(rt).toBeDefined()
    expect(rt?.name).toBe('codex')
  })
})

describe('toCodexSandboxValue (PAN-1799)', () => {
  it("translates Overdeck's abstract 'workspace' to workspace-write", () => {
    expect(toCodexSandboxValue('workspace')).toBe('workspace-write');
  });
  it('passes through valid codex values unchanged', () => {
    expect(toCodexSandboxValue('read-only')).toBe('read-only');
    expect(toCodexSandboxValue('workspace-write')).toBe('workspace-write');
    expect(toCodexSandboxValue('danger-full-access')).toBe('danger-full-access');
  });
  it('defaults undefined and unknown values to workspace-write', () => {
    expect(toCodexSandboxValue(undefined)).toBe('workspace-write');
    expect(toCodexSandboxValue('bogus')).toBe('workspace-write');
  });
});
