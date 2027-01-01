/**
 * PAN-5754 WI-5: the agent-isolation-guard PreToolUse hook keeps Edit/Write/
 * MultiEdit/NotebookEdit inside the isolation policy and fails closed.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { renderIsolationClaudeSettings } from '../../src/lib/agent-isolation/claude-settings.js'
import type { IsolationPolicy } from '../../src/lib/agent-isolation/policy.js'

const SCRIPT_PATH = join(process.cwd(), 'sync-sources', 'hooks', 'agent-isolation-guard')

let root: string
let workspace: string
let home: string
let policyFile: string

function runHook(payload: unknown, policy: string | null = policyFile, extraEnv: NodeJS.ProcessEnv = {}): { stdout: string; status: number | null } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
  if (policy === null) delete env.OVERDECK_ISOLATION_POLICY
  else env.OVERDECK_ISOLATION_POLICY = policy
  const result = spawnSync(process.execPath, [SCRIPT_PATH], { input: JSON.stringify(payload), env, encoding: 'utf8' })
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

  it('judges a link by its destination also when that does not exist yet, on every level', () => {
    symlinkSync(join(home, 'new.yaml'), join(workspace, 'new.yaml'))
    symlinkSync('new.yaml', join(workspace, 'second.yaml'))
    symlinkSync(join(home, 'gone'), join(workspace, 'dir'))
    for (const name of ['new.yaml', 'second.yaml', join('dir', 'a', 'b.ts')]) {
      const result = runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, name) } })
      expect(decision(result.stdout), name).toBe('deny')
      expect(result.stdout).toContain(home)
    }
    symlinkSync(join(workspace, 'later'), join(workspace, 'inside'))
    expect(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'inside', 'a.ts') } }).stdout).toBe('')
  })

  it('denies a link that leads to itself', () => {
    symlinkSync('loop', join(workspace, 'loop'))
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'loop') } }).stdout)).toBe('deny')
  })

  it('allows a new file in a new folder', () => {
    expect(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'new', 'a.ts') } })).toEqual({ stdout: '', status: 0 })
  })

  it('denies a folder whose name only begins like an allowed one', () => {
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: `${workspace}-other/a.ts` } }).stdout)).toBe('deny')
  })

  it('denies when the policy file is missing or unset', () => {
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'a') } }, join(root, 'nope.json')).stdout)).toBe('deny')
    expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'a') } }, null).stdout)).toBe('deny')
  })

  it.each([['no JSON', '{'], ['another version', '{"version":2,"allowWrite":["/"],"denyWrite":[]}'], ['a root that is no text', '{"version":1,"allowWrite":["/",1],"denyWrite":[]}'], ['null', 'null']])(
    'denies when the policy file holds %s',
    (_name, content) => {
      writeFileSync(policyFile, content)
      expect(decision(runHook({ tool_name: 'Write', tool_input: { file_path: join(workspace, 'a') } }).stdout)).toBe('deny')
    },
  )

  it('denies a payload without a file path, and one that is no object', () => {
    for (const payload of [{ tool_name: 'Write', tool_input: {} }, { tool_name: 'Write', tool_input: { file_path: 1 } }, null]) {
      expect(decision(runHook(payload).stdout)).toBe('deny')
    }
  })

  describe('started by its path alone, as agents from before PAN-8130 do', () => {
    let bin: string
    let guard: string
    beforeEach(() => {
      // As installed: no package.json above it says what kind of module it is.
      bin = join(root, 'the bin')
      guard = join(bin, 'agent-isolation-guard')
      mkdirSync(bin)
      copyFileSync(SCRIPT_PATH, guard)
      chmodSync(guard, 0o755)
    })
    const start = (file: string, path = process.env.PATH ?? '') => spawnSync(guard, [], {
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } }),
      env: { HOME: root, PATH: path, OVERDECK_ISOLATION_POLICY: policyFile },
      encoding: 'utf8',
    })
    const PLAIN_PATH = () => {
      symlinkSync('/bin/sh', join(bin, 'sh'))
      return bin
    }

    it('answers as with Node', () => {
      expect(start(join(workspace, 'a.ts'))).toMatchObject({ status: 0, stdout: '', stderr: '' })
      expect(decision(start(join(home, 'config.yaml')).stdout)).toBe('deny')
    })

    it('blocks every edit when Node is missing', () => {
      const result = start(join(workspace, 'a.ts'), PLAIN_PATH())
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('needs Node')
    })

    it('blocks every edit when Node fails', () => {
      const path = PLAIN_PATH()
      writeFileSync(join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      expect(start(join(workspace, 'a.ts'), path).status).toBe(2)
    })
  })

  it('the command of a new launch blocks when Node or the guard file is gone', () => {
    const policy = JSON.parse(readFileSync(policyFile, 'utf8')) as object
    const status = (guard: string, node: string) => {
      const settings = renderIsolationClaudeSettings({ ...policy, denyRead: [], allowRead: [], allowedDomains: ['*'], deniedTools: [], claudeProjects: { root: '/p', own: [] } } as unknown as IsolationPolicy, guard, policyFile, node)
      const [{ hooks: [hook] }] = (settings.hooks as { PreToolUse: [{ hooks: [{ command: string }] }] }).PreToolUse
      return spawnSync('sh', ['-c', hook.command], { input: JSON.stringify({ tool_input: { file_path: join(workspace, 'a.ts') } }), encoding: 'utf8' }).status
    }
    expect(status(SCRIPT_PATH, process.execPath)).toBe(0)
    expect(status(join(root, 'gone'), process.execPath)).toBe(2)
    expect(status(SCRIPT_PATH, join(root, 'gone'))).toBe(2)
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
