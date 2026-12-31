/**
 * PAN-6116: the tsc wrapper makes local `--noEmit` lanes incremental. Each test
 * starts the real wrapper in a temporary project.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(__dirname, '../../..')
const WRAPPER = join(REPO_ROOT, 'scripts', 'tsc-admitted.mjs')
const LANE = ['--noEmit', '-p', 'tsconfig.json']

describe('tsc-admitted incremental lanes (PAN-6116)', () => {
  let cwd: string
  let tsc: string

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6116-tsc-')))
    mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true })
    tsc = join(cwd, 'node_modules', '.bin', 'tsc')
  })
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  /** Run the wrapper as a lane inside an admitted chain, so no test enters the real queue. */
  function runWrapper(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const { CI: _ci, ...env } = process.env
    return spawnSync(process.execPath, [WRAPPER, ...args], {
      cwd,
      env: { ...env, OVERDECK_GATE_ADMITTED: '1', ...extraEnv },
      encoding: 'utf8',
    })
  }

  /** A tsc that prints its arguments, one per line. */
  function useEchoTsc(): void {
    writeFileSync(tsc, `#!${process.execPath}\nfor (const arg of process.argv.slice(2)) console.log(arg)\n`)
    chmodSync(tsc, 0o755)
  }

  const received = (stdout: string): string[] => stdout.split('\n').filter(Boolean)

  const buildInfoFile = (args: string[]): string => {
    const tscArgs = received(runWrapper(args).stdout)
    return tscArgs[tscArgs.indexOf('--tsBuildInfoFile') + 1]!
  }

  it('adds a build-info file under .cache/tsc to a --noEmit lane', () => {
    useEchoTsc()
    const run = runWrapper(LANE)
    expect(run.status).toBe(0)
    const tscArgs = received(run.stdout)
    expect(tscArgs.slice(0, -1)).toEqual([...LANE, '--incremental', '--tsBuildInfoFile'])
    expect(tscArgs.at(-1)).toMatch(new RegExp(`^${join(cwd, '.cache', 'tsc')}/[0-9a-f]{16}\\.tsbuildinfo$`))
    expect(existsSync(join(cwd, '.cache', 'tsc'))).toBe(true)
  })

  it('gives two projects two build-info files, and one project the same file twice', () => {
    useEchoTsc()
    const first = buildInfoFile(['--noEmit', '-p', 'a/tsconfig.json'])
    expect(buildInfoFile(['--noEmit', '-p', 'b/tsconfig.json'])).not.toBe(first)
    expect(buildInfoFile(['--noEmit', '-p', 'a/tsconfig.json'])).toBe(first)
  })

  it('passes the arguments unchanged under CI', () => {
    useEchoTsc()
    expect(received(runWrapper(LANE, { CI: 'true' }).stdout)).toEqual(LANE)
    expect(existsSync(join(cwd, '.cache'))).toBe(false)
  })

  it.each([
    ['-p', 'tsconfig.json'],
    ['--noEmit', '--incremental', '-p', 'tsconfig.json'],
    ['--noEmit', '--tsBuildInfoFile', 'own.tsbuildinfo'],
  ])('passes the arguments unchanged without --noEmit or when the caller sets --incremental or --tsBuildInfoFile: %s %s', (...args) => {
    useEchoTsc()
    expect(received(runWrapper(args).stdout)).toEqual(args)
  })

  it('runs the Effect diagnostics lanes from scratch', () => {
    useEchoTsc()
    const args = ['--noEmit', '-p', 'src/dashboard/server/tsconfig.effect-diag.json']
    expect(received(runWrapper(args).stdout)).toEqual(args)
  })

  it('checks from scratch when .cache/tsc cannot be created', () => {
    useEchoTsc()
    writeFileSync(join(cwd, '.cache'), '')
    const run = runWrapper(LANE)
    expect(run.status).toBe(0)
    expect(received(run.stdout)).toEqual(LANE)
    expect(run.stderr).toMatch(/^\[tsc-cache\] checking from scratch: .+\n$/)
  })

  it('reports a type error made after the first run', () => {
    symlinkSync(join(REPO_ROOT, 'node_modules', '.bin', 'tsc'), tsc)
    writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, types: [], module: 'esnext', moduleResolution: 'bundler' },
      files: ['value.ts', 'user.ts'],
    }))
    writeFileSync(join(cwd, 'value.ts'), 'export const value: number = 1\n')
    writeFileSync(join(cwd, 'user.ts'), "import { value } from './value'\nexport const copy: number = value\n")
    const first = runWrapper(LANE)
    expect(first.stdout).toBe('')
    expect(first.status).toBe(0)

    writeFileSync(join(cwd, 'value.ts'), "export const value: string = 'one'\n")
    for (const run of [runWrapper(LANE), runWrapper(LANE)]) {
      expect(run.stdout).toContain('user.ts(2,14): error TS2322')
      expect(run.status).not.toBe(0)
    }
  }, 60_000)
})
