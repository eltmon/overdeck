import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const frontendRoot = resolve(import.meta.dirname, '../../../src/dashboard/frontend')
const homes: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  vi.doUnmock('node:os')
  vi.resetModules()
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true })
})

async function loadConfig(): Promise<{ workers?: number; globalSetup?: string; expect?: { timeout?: number } }> {
  vi.resetModules()
  const { default: config } = await import('../../../src/dashboard/frontend/playwright.config.js')
  return config as { workers?: number; globalSetup?: string; expect?: { timeout?: number } }
}

describe('playwright.config.ts worker cap (PAN-7024)', () => {
  it('caps local runs at 4 workers on a 24-CPU host', async () => {
    vi.stubEnv('CI', undefined)
    vi.doMock('node:os', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:os')>()
      return { ...actual, cpus: () => Array.from({ length: 24 }, () => ({}) as never) }
    })
    const config = await loadConfig()
    expect(config.workers).toBe(4)
    expect(config.globalSetup).toBe('../../../tests/playwright-global-setup.ts')
  })

  it("never exceeds Playwright's own default on a small host", async () => {
    vi.stubEnv('CI', undefined)
    vi.doMock('node:os', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:os')>()
      return { ...actual, cpus: () => Array.from({ length: 4 }, () => ({}) as never) }
    })
    expect((await loadConfig()).workers).toBe(2)

    vi.resetModules()
    vi.doMock('node:os', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:os')>()
      return { ...actual, cpus: () => Array.from({ length: 1 }, () => ({}) as never) }
    })
    expect((await loadConfig()).workers).toBe(1)
  })

  it('leaves workers unset in CI, and looks for left-over tmux servers there too', async () => {
    vi.stubEnv('CI', 'true')
    const config = await loadConfig()
    expect(config.workers).toBeUndefined()
    expect(config.globalSetup).toBe('../../../tests/playwright-global-setup.ts')
  })

  it('gives expect 15 s on CI and 5 s locally', async () => {
    vi.stubEnv('CI', 'true')
    expect((await loadConfig()).expect?.timeout).toBe(15_000)

    vi.stubEnv('CI', undefined)
    expect((await loadConfig()).expect?.timeout).toBe(5_000)
  })

  it('a real local run waits for a slot and says why', async () => {
    const home = mkdtempSync(join(tmpdir(), 'playwright-config-admission-'))
    homes.push(home)
    const admissionRoot = join(home, 'verification-workers', 'admission')
    mkdirSync(admissionRoot, { recursive: true })
    const now = Date.now()
    const ownerBody = (pid: number) => JSON.stringify({
      ticketId: `${now}-${pid}`,
      pid,
      workspacePath: '/held',
      gateName: 'held',
      attempt: 1,
      createdAt: now,
      acquiredAt: now,
    })
    writeFileSync(join(admissionRoot, 'owner.json'), ownerBody(process.pid))
    writeFileSync(join(admissionRoot, 'slot-1.json'), ownerBody(process.pid))

    const cli = createRequire(join(frontendRoot, 'package.json')).resolve('@playwright/test/cli')
    const outputDir = mkdtempSync(join(tmpdir(), 'playwright-config-output-'))
    homes.push(outputDir)

    const env: NodeJS.ProcessEnv = { ...process.env, OVERDECK_HOME: home }
    delete env.CI
    delete env.OVERDECK_GATE_ADMITTED
    delete env.OVERDECK_GATE_ADMISSION
    delete env.PWDEBUG

    // `--output=<dir>` (one token): a separate `--output`, `<dir>` pair would itself be an
    // unresolved filter and make busyWorkers fall back to the full worker count (D4).
    const child = spawn(process.execPath, [cli, 'test', 'tests/route-teardown.spec.ts', '--reporter=line', `--output=${outputDir}`], {
      cwd: frontendRoot,
      env,
    })

    let output = ''
    let settled = false
    try {
      await new Promise<void>((resolveWait, reject) => {
        const onData = (chunk: Buffer) => {
          output += chunk.toString()
          if (output.includes('[gate-admission] playwright:workers-1 waiting for a free admission slot')) {
            settled = true
            resolveWait()
          }
        }
        child.stdout?.on('data', onData)
        child.stderr?.on('data', onData)
        child.once('exit', () => {
          if (!settled) reject(new Error(`child exited before admission wait printed. Output:\n${output}`))
        })
        child.once('error', reject)
      })
    } finally {
      child.kill('SIGKILL')
      await new Promise((resolveClose) => child.once('close', resolveClose))
    }
  }, 30_000)
})
