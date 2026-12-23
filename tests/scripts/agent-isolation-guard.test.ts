/**
 * PAN-5754 WI-5: the agent-isolation-guard PreToolUse hook keeps Edit/Write/
 * MultiEdit/NotebookEdit inside the isolation policy and fails closed.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT_PATH = join(process.cwd(), 'sync-sources', 'hooks', 'agent-isolation-guard')

let root: string
let workspace: string
let home: string
let policyFile: string

function runHook(payload: unknown, policy: string | null = policyFile, extraEnv: NodeJS.ProcessEnv = {}): { stdout: string; status: number | null } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
  if (policy === null) delete env.OVERDECK_ISOLATION_POLICY
  else env.OVERDECK_ISOLATION_POLICY = policy
  const result = spawnSync('bash', [SCRIPT_PATH], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  return { stdout: result.stdout, status: result.status }
}

function decision(stdout: string): string | undefined {
  if (!stdout.trim()) return undefined
  return (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-guard-')))
  workspace = join(root, 'ws')
  home = join(root, 'home', '.overdeck')
  mkdirSync(join(workspace, '.claude'), { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.yaml'), 'x: 1\n')
  policyFile = join(root, 'policy.json')
  writeFileSync(policyFile, JSON.stringify({
    version: 1,
    allowWrite: [workspace, join(home, 'logs')],
    denyWrite: [join(workspace, '.claude'), join(home, 'config.yaml')],
  }))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('agent-isolation-guard', () => {
  it('allows a Write to a workspace file silently', () => {
    const result = runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'src', 'a.ts') }, cwd: workspace })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })

  it('allows a NotebookEdit and a relative path resolved against the payload cwd', () => {
    expect(runHook({ tool_name: 'NotebookEdit', tool_input: { notebook_path: join(workspace, 'n.ipynb') } }).stdout).toBe('')
    expect(runHook({ tool_name: 'Edit', tool_input: { file_path: 'src/b.ts' }, cwd: workspace }).stdout).toBe('')
  })

  it('denies a path outside the writable roots', () => {
    const result = runHook({ tool_name: 'Edit', tool_input: { file_path: join(home, 'config.yaml') }, cwd: workspace })
    expect(result.status).toBe(0)
    expect(decision(result.stdout)).toBe('deny')
    expect(result.stdout).toContain("outside this agent's writable paths")
  })

  it('denies a write-denied path inside an allowed root', () => {
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, '.claude', 'settings.json') } }).stdout)).toBe('deny')
  })

  it('judges a cwd symlink by its destination', () => {
    symlinkSync(join(home, 'config.yaml'), join(workspace, 'innocent.yaml'))
    const result = runHook({ tool_name: 'Edit', tool_input: { file_path: join(workspace, 'innocent.yaml') }, cwd: workspace })
    expect(decision(result.stdout)).toBe('deny')
    expect(result.stdout).toContain(join(home, 'config.yaml'))
  })

  it('falls back to node when realpath has no -m (BSD realpath on macOS)', () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'realpath'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(bin, 'realpath'), 0o755)
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}` }
    symlinkSync(join(home, 'config.yaml'), join(workspace, 'innocent.yaml'))
    expect(decision(runHook({ tool_name: 'Edit', tool_input: { file_path: join(workspace, 'innocent.yaml') } }, policyFile, env).stdout)).toBe('deny')
    expect(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'new', 'a.ts') } }, policyFile, env).stdout).toBe('')
  })

  it('denies when the policy file is missing or unset', () => {
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'a') } }, join(root, 'nope.json')).stdout)).toBe('deny')
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'a') } }, null).stdout)).toBe('deny')
  })

  it('denies a payload without a file path', () => {
    expect(decision(runHook({ tool_name: 'Write', tool_input: {} }).stdout)).toBe('deny')
  })

  describe('path normalisation (PAN-6288)', () => {
    it('denies a leading ~/ path, trimmed or not, naming the resolved HOME path', () => {
      for (const filePath of ['~/other/x', '  ~/other/x']) {
        const result = runHook({ tool_name: 'Edit', tool_input: { file_path: filePath }, cwd: workspace })
        expect(decision(result.stdout)).toBe('deny')
        expect(result.stdout).toContain(join(process.env.HOME ?? '', 'other', 'x'))
      }
    })

    it('denies a bare ~', () => {
      expect(decision(runHook({ tool_name: 'Edit', tool_input: { file_path: '~' }, cwd: workspace }).stdout)).toBe('deny')
    })

    it('denies a leading-space or BOM/NBSP-prefixed absolute path, naming the path', () => {
      for (const filePath of [' /etc/passwd', '\u00a0\ufeff/etc/passwd']) {
        const result = runHook({ tool_name: 'Edit', tool_input: { file_path: filePath }, cwd: workspace })
        expect(decision(result.stdout)).toBe('deny')
        expect(result.stdout).toContain('/etc/passwd')
      }
    })

    it('allows a ~/ path that expands into the workspace', () => {
      const result = runHook({ tool_name: 'Write', tool_input: { file_path: '~/ws/a.ts' }, cwd: workspace }, policyFile, { HOME: root })
      expect(result.stdout).toBe('')
    })

    it('allows a relative path with trailing or internal spaces', () => {
      expect(runHook({ tool_name: 'Edit', tool_input: { file_path: 'a.ts  ' }, cwd: workspace }).stdout).toBe('')
      expect(runHook({ tool_name: 'Edit', tool_input: { file_path: 'a b.ts' }, cwd: workspace }).stdout).toBe('')
    })

    it('treats ~bob/x as relative to the workspace, not an expansion', () => {
      expect(runHook({ tool_name: 'Edit', tool_input: { file_path: '~bob/x' }, cwd: workspace }).stdout).toBe('')
    })

    it('denies a path of only spaces, naming no file path', () => {
      const result = runHook({ tool_name: 'Edit', tool_input: { file_path: '   ' }, cwd: workspace })
      expect(decision(result.stdout)).toBe('deny')
      expect(result.stdout).toContain('names no file path')
    })

    it('denies a ~/ path when HOME is empty, naming HOME as unset', () => {
      const result = runHook({ tool_name: 'Edit', tool_input: { file_path: '~/x' }, cwd: workspace }, policyFile, { HOME: '' })
      expect(decision(result.stdout)).toBe('deny')
      expect(result.stdout).toContain('HOME is not set')
    })

    it('denies a NotebookEdit whose notebook_path is a trimmed ~/ path', () => {
      const result = runHook({ tool_name: 'NotebookEdit', tool_input: { notebook_path: '  ~/other/n.ipynb' }, cwd: workspace })
      expect(decision(result.stdout)).toBe('deny')
    })
  })
})
