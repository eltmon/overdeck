/**
 * pi runtime (PAN-5212): registration and the launch it generates, mirroring
 * the ohmypi runtime tests. tmux and the binary lookup are mocked, so no pane
 * and no real `pi` process start.
 */
import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mocks = vi.hoisted(() => ({
  prepareHarnessLaunch: vi.fn(async () => ({
    binaryPath: '/home/test/.nvm/bin/pi',
    pathExport: `export PATH='/home/test/.nvm/bin':"$PATH"`,
  })),
  createSession: vi.fn(),
}))

vi.mock('../../harness-binary.js', () => ({ prepareHarnessLaunch: mocks.prepareHarnessLaunch }))
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  createSession: mocks.createSession,
}))

import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js'
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js'
import { OhmypiRuntimeSync } from '../ohmypi.js'
import { createPiRuntimeSync } from '../pi.js'
import { getRuntime } from '../index.js'

function withFakeHome(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'pan-pi-runtime-'))
  const originalHome = process.env['HOME']
  const originalOverdeckHome = process.env.OVERDECK_HOME
  const originalPiDir = process.env.PI_CODING_AGENT_DIR
  process.env['HOME'] = home
  process.env.OVERDECK_HOME = join(home, '.overdeck')
  delete process.env.PI_CODING_AGENT_DIR
  return {
    home,
    cleanup: () => {
      if (originalHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = originalHome
      if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME
      else process.env.OVERDECK_HOME = originalOverdeckHome
      if (originalPiDir !== undefined) process.env.PI_CODING_AGENT_DIR = originalPiDir
      rmSync(home, { recursive: true, force: true })
    },
  }
}

describe('pi runtime registration (PAN-5212)', () => {
  it('the global registry serves pi with the pi binary behavior', () => {
    const runtime = getRuntime('pi')
    expect(runtime?.name).toBe('pi')
    expect(runtime?.getHarnessBehavior().executableName).toBe('pi')
    expect(getRuntime('ohmypi')?.getHarnessBehavior().executableName).toBe('omp')
  })

  it('createPiRuntimeSync builds the shared pi-family adapter for pi', () => {
    const runtime = createPiRuntimeSync()
    expect(runtime).toBeInstanceOf(OhmypiRuntimeSync)
    expect(runtime.name).toBe('pi')
  })
})

describe('pi runtime spawnAgent (PAN-5212)', () => {
  let h: ReturnType<typeof withFakeHome>
  beforeEach(() => {
    h = withFakeHome()
    mocks.createSession.mockReset()
    mocks.createSession.mockReturnValue(Effect.void)
    mocks.prepareHarnessLaunch.mockClear()
  })
  afterEach(() => { vi.unstubAllEnvs(); h.cleanup() })

  function agentDir(agentId: string): string {
    const dir = join(h.home, '.overdeck', 'agents', agentId)
    mkdirSync(join(dir, 'sessions'), { recursive: true })
    // Pre-create the extension's ready marker so spawnAgent does not wait.
    writeFileSync(join(dir, 'ready.json'), JSON.stringify({ sessionId: 'irrelevant' }))
    return dir
  }

  it('launches `pi --mode rpc` with --no-approve, a provider-qualified model and --session resume', async () => {
    const agentId = 'agent-pi-resume'
    const dir = agentDir(agentId)
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify([
      { sessionId: 'sess-pi-4242', at: '2026-11-13T00:00:00.000Z', source: 'session-start' },
    ]))

    const agent = await createPiRuntimeSync().spawnAgent({
      agentId,
      workspace: h.home,
      model: 'glm-5.3',
      piExtensionPath: '/tmp/fake-pi-extension/dist/index.js',
    } as Parameters<OhmypiRuntimeSync['spawnAgent']>[0])

    expect(mocks.prepareHarnessLaunch).toHaveBeenCalledWith('pi', { model: 'glm-5.3' })
    expect(agent.runtime).toBe('pi')
    const launcher = readFileSync(join(dir, 'pi-launcher.sh'), 'utf-8')
    expect(launcher).toMatch(/(^|\s)pi --mode rpc /m)
    expect(launcher).not.toMatch(/\bomp\b --mode/)
    expect(launcher).toContain('--no-approve')
    expect(launcher).toContain("--model 'zai/glm-5.3'")
    expect(launcher).toContain("--session 'sess-pi-4242'")
    expect(launcher).not.toContain('--resume')
    expect(launcher).toContain("--extension '/tmp/fake-pi-extension/dist/index.js'")
    expect(mocks.createSession).toHaveBeenCalledWith(agentId, h.home, `bash ${join(dir, 'pi-launcher.sh')}`, expect.anything())
  })

  it('drops the credentials of a vendor that has one writer before the launcher runs (PAN-8213)', async () => {
    const odb = setupOverdeckTestDb()
    try {
      ownVendorForTest()
      const agentId = 'agent-pi-owned'
      // The test database has a home of its own, which is the one that counts now.
      const dir = join(process.env.OVERDECK_HOME!, 'agents', agentId)
      mkdirSync(join(dir, 'sessions'), { recursive: true })
      writeFileSync(join(dir, 'ready.json'), JSON.stringify({ sessionId: 'irrelevant' }))
      await createPiRuntimeSync().spawnAgent({ agentId, workspace: h.home, model: 'glm-5.3', piExtensionPath: '/tmp/fake-pi-extension/dist/index.js' } as Parameters<OhmypiRuntimeSync['spawnAgent']>[0])
      const [, , command, options] = mocks.createSession.mock.calls[0]! as [string, string, string, { env: Record<string, string> }]
      const launcher = join(dir, 'pi-launcher.sh')
      expect(command.endsWith(`bash ${launcher}`)).toBe(true)
      writeFileSync(launcher, 'env\n')
      const left = execFileSync('sh', ['-c', command], { env: { PATH: process.env['PATH']!, GITHUB_TOKEN: 'inherited', COLOR: 'blue', ...options.env }, encoding: 'utf8' })
      expect(left).not.toContain('GITHUB_TOKEN')
      for (const kept of ['COLOR=blue', `OVERDECK_AGENT_ID=${agentId}`]) expect(left).toContain(kept)
    } finally {
      teardownOverdeckTestDb(odb)
    }
  })

  it('provisions models missing from pi\'s catalog into ~/.pi/agent/models.json', async () => {
    const agentId = 'agent-pi-provision'
    vi.stubEnv('PATH', '/usr/bin:/bin') // no installed pi: every planned id counts as missing
    agentDir(agentId)

    await createPiRuntimeSync().spawnAgent({
      agentId,
      workspace: h.home,
      model: 'grok-4.7',
      piExtensionPath: '/tmp/fake-pi-extension/dist/index.js',
    } as Parameters<OhmypiRuntimeSync['spawnAgent']>[0])

    const registry = JSON.parse(readFileSync(join(h.home, '.pi', 'agent', 'models.json'), 'utf-8'))
    expect(registry.providers.xai.models.map((m: { id: string }) => m.id)).toContain('grok-4.7')
    // A built-in provider gets models only: no provider-level override of pi's own xai config.
    expect(registry.providers.xai.baseUrl).toBeUndefined()
    expect(registry.providers.xai.apiKey).toBeUndefined()
  })
})
