// Seed an unregistered folder with an uncommitted file (PAN-6993 WI-4).
//
//   node --import tsx tests/fixtures/seed-unregistered-folder.ts --root <dir> --home <dir>
//
// Creates, under <root>: a plain git repository `unregistered-folder` with one
// commit (README.md) and an untracked `notes.html`. It does **not** call
// `registerProject`, so the folder is in no explorer root. Registers a
// conversation `unregistered-1` whose cwd is that folder, and writes its
// Claude Code transcript with a `Write` tool-use record for `notes.html`, so
// the Changes tab lists it under "Not committed yet".
//
// Refuses to run against the operator's real Overdeck home (same rule as
// `scripts/dev/seed-workflow-fixture.ts`): `OVERDECK_HOME` must be set and
// must not be `<os.homedir()>/.overdeck`.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createConversation, markConversationEnded } from '../../../../lib/overdeck/conversations.js'
import { claudeProjectDir, claudeProjectsRoot } from '../../../../lib/runtimes/storage/claude-code.js'

const execFileAsync = promisify(execFile)

export interface SeedUnregisteredFolderOptions {
  root: string
  home: string
  now?: Date
}

export interface SeedUnregisteredFolderResult {
  folderPath: string
  conversation: 'unregistered-1'
  notesText: string
}

export const REFUSAL_MESSAGE = 'Refusing to seed: OVERDECK_HOME must be an isolated test home'
export const NOTES_TEXT = '<p>hello from the unregistered folder</p>\n'

async function assertIsolatedHome(): Promise<void> {
  const configured = process.env.OVERDECK_HOME
  if (!configured) throw new Error(REFUSAL_MESSAGE)
  const realHome = join(homedir(), '.overdeck')
  const [resolvedConfigured, resolvedReal] = await Promise.all([
    realpath(configured).catch(() => resolve(configured)),
    realpath(realHome).catch(() => resolve(realHome)),
  ])
  if (resolvedConfigured === resolvedReal) throw new Error(REFUSAL_MESSAGE)
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
}

interface TranscriptRecord {
  type: 'user' | 'assistant'
  uuid: string
  parentUuid: string | null
  timestamp: string
  sessionId: string
  cwd: string
  message: { id?: string; role: 'user' | 'assistant'; content: unknown }
}

function transcript(sessionId: string, cwd: string, entries: Array<{ role: 'user' | 'assistant'; at: Date; content: unknown }>): string {
  let parent: string | null = null
  const lines: string[] = []
  entries.forEach((entry, index) => {
    const uuid = randomUUID()
    const record: TranscriptRecord = {
      type: entry.role,
      uuid,
      parentUuid: parent,
      timestamp: entry.at.toISOString(),
      sessionId,
      cwd,
      message: {
        ...(entry.role === 'assistant' ? { id: `msg_${sessionId.slice(0, 8)}_${index}` } : {}),
        role: entry.role,
        content: entry.content,
      },
    }
    parent = uuid
    lines.push(JSON.stringify(record))
  })
  return `${lines.join('\n')}\n`
}

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return [{ type: 'tool_use', id, name, input }]
}

function toolResult(toolUseId: string, content: string) {
  return [{ type: 'tool_result', tool_use_id: toolUseId, content }]
}

export async function seedUnregisteredFolder(opts: SeedUnregisteredFolderOptions): Promise<SeedUnregisteredFolderResult> {
  await assertIsolatedHome()
  const now = opts.now ?? new Date()
  const root = resolve(opts.root)
  const folderPath = join(root, 'unregistered-folder')

  await mkdir(root, { recursive: true })
  await rm(folderPath, { recursive: true, force: true })
  await mkdir(folderPath, { recursive: true })
  await git(folderPath, ['init', '-q', '-b', 'main'])
  await git(folderPath, ['config', 'user.name', 'Fixture'])
  await git(folderPath, ['config', 'user.email', 'fixture@example.invalid'])
  await git(folderPath, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(folderPath, 'README.md'), '# Unregistered folder\n\nSeeded by tests/fixtures/seed-unregistered-folder.ts.\n')
  await git(folderPath, ['add', 'README.md'])
  await git(folderPath, ['commit', '-q', '-m', 'chore: initial commit'])

  const notesPath = join(folderPath, 'notes.html')
  await writeFile(notesPath, NOTES_TEXT)

  const uuid = randomUUID()
  createConversation({
    name: 'unregistered-1',
    cwd: folderPath,
    harness: 'claude-code',
    title: 'Unregistered folder conversation',
    tmuxSession: 'conv-unregistered-1',
    claudeSessionId: uuid,
    projectKey: 'workflow-fixture',
    workspaceId: null,
  })
  markConversationEnded('unregistered-1', now.getTime())

  const transcriptDir = claudeProjectDir(folderPath, claudeProjectsRoot(opts.home))
  await mkdir(transcriptDir, { recursive: true })
  await writeFile(
    join(transcriptDir, `${uuid}.jsonl`),
    transcript(uuid, folderPath, [
      { role: 'user', at: new Date(now.getTime() - 60_000), content: 'Add a notes file.' },
      { role: 'assistant', at: new Date(now.getTime() - 50_000), content: toolUse('toolu_write_notes', 'Write', { file_path: notesPath, content: NOTES_TEXT }) },
      { role: 'user', at: new Date(now.getTime() - 49_000), content: toolResult('toolu_write_notes', `File created successfully at: ${notesPath}`) },
    ]),
  )

  return { folderPath, conversation: 'unregistered-1', notesText: NOTES_TEXT }
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const root = argValue(args, '--root')
  const home = argValue(args, '--home')
  if (!root || !home) {
    console.error('usage: node --import tsx tests/fixtures/seed-unregistered-folder.ts --root <dir> --home <dir>')
    process.exit(2)
  }
  seedUnregisteredFolder({ root, home })
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}
