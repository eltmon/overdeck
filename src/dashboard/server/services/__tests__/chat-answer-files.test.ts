/** PAN-8250 WI-2: which files a conversation can name for its answer, and until when. Real files and a real store. */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PASSED_OWNER, passedByApproval } from '../../../../../tests/helpers/passed.js';
import { getAgentTmpDir, shortScratchName } from '../../../../lib/agent-tmpdir.js';
import { encodeClaudeProjectDir } from '../../../../lib/runtimes/storage/claude-code.js';
import { AnswerFiles, answerFolders, type AttachResult, hidesSecret, keptFiles } from '../chat-answer-files.js';
import { ChatFiles } from '../chat-files.js';
import { answerFileKey, ChatTies, ChatTieStore, type ChatTie, type ChatTieProvider, type TiedMessage, type TieSaid } from '../chat-ties.js';

const PATCH = '--- a/src/export.ts\n+++ b/src/export.ts\n@@ -1 +1 @@\n-old\n+new\n';

let dir: string;
let project: string;
let scratch: string;
let next: number;
let files: ChatFiles;
let ties: ChatTies;
let answers: AnswerFiles;
let refusing: string[];

function open(): void {
  files = new ChatFiles({ root: () => join(dir, 'chat-files') });
  ties = new ChatTies({
    store: new ChatTieStore(() => join(dir, 'chat-ties.json')), installs: { get: async () => null }, files, queued: () => undefined, now: () => 1, newId: () => `id-${(next += 1)}`,
  });
  answers = new AnswerFiles({ ties, files, folders: async () => ({ cwd: project, folders: [project, scratch] }), placeRefuses: (door, place) => refusing.includes(`${door} ${place}`) });
}

/** A message that otter answers now. */
async function asked(provider: ChatTieProvider = 'google-chat', more: Partial<TieSaid> = {}): Promise<{ tie: ChatTie; id: string }> {
  const place = { provider, installationId: '42', place: 'AAAA' };
  const connected = await ties.connect({ ...place, placeLabel: 'Team', conversation: 'otter' });
  await ties.enqueue(place, { thread: 't1', eventId: `e${(next += 1)}`, requester: 'olive', name: null, text: 'the patch, please', files: 0, passed: PASSED_OWNER, ...more });
  const { message } = (await ties.messages()).at(-1)!;
  await ties.change(message, { state: 'sending', conversation: 'otter', sentAt: 1 });
  await ties.change({ id: message.id, state: 'sending' }, { state: 'sent', text: '' });
  return { tie: connected.tie, id: message.id };
}
const messageOf = async (id: string): Promise<TiedMessage> => (await ties.messages()).find(({ message }) => message.id === id)!.message;
const put = async (name: string, content: string | Buffer = PATCH, folder = project): Promise<string> => {
  const path = join(folder, name);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content);
  return path;
};
const kept = (result: AttachResult): string[] => (result.ok ? result.set.kept.map(({ name }) => name) : [result.code]);
const left = (result: AttachResult): Record<string, string> => (result.ok ? Object.fromEntries(result.set.left.map(({ name, why }) => [name, why])) : { [result.code]: result.error });

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'answer-files-')));
  project = join(dir, 'project');
  scratch = join(dir, 'scratch');
  await mkdir(project);
  await mkdir(scratch);
  next = 0;
  refusing = [];
  open();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('what is kept', () => {
  it('copies files of the project and the scratch folder, and a later change on disk changes nothing', async () => {
    const { tie, id } = await asked();
    await put('out/fix.patch');
    const note = await put('note.md', 'read me', scratch);
    const result = await answers.attach('otter', id, ['out/fix.patch', note]);
    expect([kept(result), left(result)]).toEqual([['fix.patch', 'note.md'], {}]);
    expect(result).toMatchObject({ ok: true, folders: [project, scratch] });
    expect((await messageOf(id)).attached).toBe(true);

    await put('out/fix.patch', 'something else');
    await rm(note);
    open();
    const taken = await answers.take(tie, { id });
    expect(taken?.kept.map(({ name, size }) => [name, size])).toEqual([['fix.patch', PATCH.length], ['note.md', 7]]);
    expect(String(await files.read(answerFileKey(tie, id), 1))).toBe(PATCH);
  });

  it('a kept file has its path and sha256, also after a restart', async () => {
    const { tie, id } = await asked();
    const path = await put('out/fix.patch');
    await symlink(path, join(project, 'link.patch'));
    await answers.attach('otter', id, ['link.patch', 'gone.patch']);
    await put('out/fix.patch', 'something else');
    open();
    const key = answerFileKey(tie, id);
    const sha256 = createHash('sha256').update(PATCH).digest('hex');
    expect(keptFiles(key, (await answers.take(tie, { id }))!)).toEqual({
      key, names: ['link.patch', 'gone.patch'], kept: ['link.patch'], sources: [{ name: 'link.patch', path, sha256 }],
    });

    // A wrong source costs the source, not the set.
    const stored = join(dir, 'chat-files', key, 'set.json');
    const set = JSON.parse(await readFile(stored, 'utf8')) as { kept: { source: unknown }[] };
    set.kept[0]!.source = { path, sha256: 7 };
    await writeFile(stored, JSON.stringify(set));
    open();
    expect(keptFiles(key, (await answers.take(tie, { id }))!)).toMatchObject({ kept: ['link.patch'], sources: [] });
  });

  it('a secret is one in the text, or a file that was left out for it', () => {
    const token = ['ghp', 'a1B2'.repeat(9)].join('_');
    expect(hidesSecret(`use ${token}`, [])).toBe(true);
    expect(hidesSecret('Here it is.', [{ name: '.env', why: 'secret' }])).toBe(true);
    expect(hidesSecret('Here it is.', [{ name: 'gone.md', why: 'missing' }])).toBe(false);
  });

  it('gives every file a name of its own, and keeps a path that is named twice once', async () => {
    const { id } = await asked();
    for (const path of ['a/fix.patch', 'b/fix.patch', 'c/fix (2).patch']) await put(path);
    expect(kept(await answers.attach('otter', id, ['a/fix.patch', 'b/fix.patch', 'c/fix (2).patch', './a/fix.patch']))).toEqual(['fix.patch', 'fix (2).patch', 'fix (2) (2).patch']);
  });

  it('replaces the files of the call before, and an empty list takes all back', async () => {
    const { tie, id } = await asked();
    await put('one.patch');
    await put('two.patch');
    const calls = [['one.patch'], ['two.patch']].map((paths) => answers.attach('otter', id, paths));
    expect((await Promise.all(calls)).map(kept)).toEqual([['one.patch'], ['two.patch']]);
    expect(files.view(answerFileKey(tie, id))?.kept.map(({ name }) => name)).toEqual(['two.patch']);

    expect(await answers.attach('otter', id, [])).toEqual({ ok: true, set: { kept: [], left: [] }, folders: [project, scratch] });
    expect((await messageOf(id)).attached).toBeUndefined();
    expect(files.view(answerFileKey(tie, id))).toBeNull();
    expect(await answers.take(tie, { id })).toBeNull();
  });
});

describe('what is refused', () => {
  it('says why for each file, and keeps no byte of it', async () => {
    const { tie, id } = await asked('slack');
    const outside = await put('elsewhere/plan.md', 'the plan', dir);
    await symlink(outside, join(project, 'link.md'));
    await symlink(join(dir, 'elsewhere'), join(project, 'linked'));
    await put('empty.txt', '');
    await put('tool.exe', 'MZ');
    await put('folder/x.txt', 'x');
    const big = await put('big.txt', 'x');
    await truncate(big, 5_242_881);
    const result = await answers.attach('otter', id, [outside, 'link.md', 'linked/plan.md', 'gone.md', 'empty.txt', 'folder', 'big.txt', 'tool.exe']);
    expect(kept(result)).toEqual([]);
    expect(left(result)).toEqual({
      'plan.md': 'outside', 'link.md': 'outside', 'plan (2).md': 'outside', 'gone.md': 'missing', 'empty.txt': 'empty', folder: 'missing', 'big.txt': 'too_big', 'tool.exe': 'kind',
    });
    // The answer still waits for the owner, who sees what was refused.
    expect((await messageOf(id)).attached).toBe(true);
    for (let n = 1; n <= 8; n += 1) expect(await files.read(answerFileKey(tie, id), n)).toBeNull();
  });

  it('keeps every kind for Google Chat and says how it goes out (PAN-8329)', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
    await put('fix.patch');
    await put('app.js', 'let a = 1');
    await put('shot.png', png);
    await put('windows.patch', PATCH.replaceAll('\n', '\r\n'));
    await put('long.log', 'x'.repeat(28_000));
    await put('site.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]));
    await put('fake.png', 'no picture');
    const names = ['fix.patch', 'app.js', 'shot.png', 'windows.patch', 'long.log', 'site.zip', 'fake.png'];
    const { tie, id } = await asked();
    const inGoogle = await answers.attach('otter', id, names);
    expect([kept(inGoogle), left(inGoogle)]).toEqual([names, {}]);
    open();
    // Read from the disk, as after a restart.
    const taken = await answers.take(tie, { id });
    expect(taken?.kept.map(({ name, type, link }) => [name, type, link])).toEqual([
      ['fix.patch', 'application/octet-stream', undefined], ['app.js', 'application/octet-stream', undefined], ['shot.png', 'image/png', 'binary'],
      ['windows.patch', 'application/octet-stream', 'text'], ['long.log', 'application/octet-stream', 'text'],
      // No kind that a page would show, because nothing checked it.
      ['site.zip', 'application/octet-stream', 'binary'], ['fake.png', 'application/octet-stream', 'binary'],
    ]);
  });

  it('checks the place, the size, keys and an empty file before the kind also for Google Chat', async () => {
    const { id } = await asked();
    await put('plan.zip', 'PK', dir);
    await put('empty.zip', '');
    await put('store.p12', Buffer.from([0x30, 0xff]));
    await put('key.log', `${'x'.repeat(28_000)} ${['ghp', 'a1B2'.repeat(9)].join('_')}`);
    await truncate(await put('big.zip', 'x'), 5_242_881);
    const result = await answers.attach('otter', id, ['../plan.zip', 'empty.zip', 'store.p12', 'key.log', 'big.zip']);
    expect([kept(result), left(result)]).toEqual([[], { 'plan.zip': 'outside', 'empty.zip': 'empty', 'store.p12': 'secret', 'key.log': 'secret', 'big.zip': 'too_big' }]);
  });

  it('Slack still refuses an archive', async () => {
    await put('site.zip', 'PK');
    await put('long.log', 'x'.repeat(28_000));
    const result = await answers.attach('otter', (await asked('slack')).id, ['site.zip', 'long.log']);
    expect(result).toMatchObject({ ok: true, set: { left: [{ name: 'site.zip', why: 'kind' }] } });
    expect(result.ok && result.set.kept.map((file) => 'link' in file)).toEqual([false]);
  });

  it('refuses the eleventh file', async () => {
    const { id } = await asked('slack');
    const names = Array.from({ length: 11 }, (_, n) => `f${n}.js`);
    for (const name of names) await put(name, 'let a = 1');
    const result = await answers.attach('otter', id, names);
    expect([kept(result), left(result)]).toEqual([names.slice(0, 10), { 'f10.js': 'too_many' }]);
  });

  it('refuses what may hold a key, a password or a sign-in', async () => {
    const { id } = await asked();
    // Built here: the push protection of GitHub would take them for real ones.
    const token = ['ghp', 'a1B2'.repeat(9)].join('_');
    const key = [`-----BEGIN ${'PRIVATE'} KEY-----`, 'MIIE', `-----END ${'PRIVATE'} KEY-----`].join('\n');
    await put('.env', 'A=1');
    await put('server.pem', 'x');
    await put('token.txt', `use ${token} for it`);
    await put('key.txt', key);
    await put('env.patch', '--- /dev/null\n+++ b/config/.env\n@@ -0,0 +1 @@\n+A=1\n');
    await put('quoted.diff', '--- "a/.ssh/id_rsa"\t2026-01-01\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n');
    await symlink(join(project, '.env'), join(project, 'settings.txt'));
    const result = await answers.attach('otter', id, ['.env', 'server.pem', 'token.txt', 'key.txt', 'env.patch', 'quoted.diff', 'settings.txt']);
    expect(kept(result)).toEqual([]);
    expect(new Set(Object.values(left(result)))).toEqual(new Set(['secret']));
  });

  it('takes a patch of a new file, and one of a folder that is named like a system folder', async () => {
    const { id } = await asked();
    await put('new.patch', '--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n');
    await put('dev.patch', '--- dev/run.sh\n+++ dev/run.sh\n@@ -1 +1 @@\n-x\n+y\n');
    expect(kept(await answers.attach('otter', id, ['new.patch', 'dev.patch']))).toEqual(['new.patch', 'dev.patch']);
  });
});

describe('who may name files, and until when', () => {
  beforeEach(async () => {
    await put('fix.patch');
  });

  it('answers 404 to another conversation, and for a message that is not on its way', async () => {
    const { tie, id } = await asked();
    expect(await answers.attach('badger', id, ['fix.patch'])).toMatchObject({ ok: false, status: 404, code: 'unknown-message' });
    expect(await answers.attach('otter', 'id-99', ['fix.patch'])).toMatchObject({ status: 404 });
    expect(files.view(answerFileKey(tie, id))).toBeNull();
    expect((await messageOf(id)).attached).toBeUndefined();
  });

  it('answers 409 when the answer was made, and when the runner has asked for the files', async () => {
    const over = { ok: false, status: 409, code: 'answer-made', error: 'The answer to this message was already made. Files can come only with a later answer.' };
    const first = await asked();
    await ties.change({ id: first.id, state: 'sent' }, { state: 'answered', answer: 'Done.' });
    expect(await answers.attach('otter', first.id, ['fix.patch'])).toEqual(over);
    expect(files.view(answerFileKey(first.tie, first.id))).toBeNull();

    const second = await asked();
    const early = answers.attach('otter', second.id, ['fix.patch']);
    const taken = answers.take(second.tie, second);
    const late = answers.attach('otter', second.id, []);
    expect(kept(await early)).toEqual(['fix.patch']);
    expect((await taken)?.kept.map(({ name }) => name)).toEqual(['fix.patch']);
    expect(await late).toEqual(over);
    expect((await messageOf(second.id)).attached).toBe(true);
  });

  it('forgets the files when the answer is made while they are copied', async () => {
    const { tie, id } = await asked();
    const load = files.load.bind(files);
    files.load = async (...call) => {
      const set = await load(...call);
      await ties.change({ id, state: 'sent' }, { state: 'answered', answer: 'Done.' });
      return set;
    };
    expect(await answers.attach('otter', id, ['fix.patch'])).toMatchObject({ status: 409, code: 'answer-made' });
    expect(files.view(answerFileKey(tie, id))).toBeNull();
  });

  it('keeps the files when the delivery is confirmed while they are copied', async () => {
    const { id } = await asked();
    await ties.change({ id, state: 'sent' }, { state: 'sending' });
    const load = files.load.bind(files);
    files.load = async (...call) => {
      const set = await load(...call);
      await ties.change({ id, state: 'sending' }, { state: 'sent' });
      return set;
    };
    expect(kept(await answers.attach('otter', id, ['fix.patch']))).toEqual(['fix.patch']);
    expect(await messageOf(id)).toMatchObject({ state: 'sent', attached: true });
  });

  it("answers 409 in a place that refused files, and for the owner's message without a thread, but not for one that was approved", async () => {
    const { tie, id } = await asked();
    refusing = ['google-chat AAAA'];
    expect(await answers.attach('otter', id, ['fix.patch'])).toEqual({ ok: false, status: 409, code: 'no-files-here', error: 'Google Chat refused files in this place, so this answer cannot have any.' });
    expect(files.view(answerFileKey(tie, id))).toBeNull();
    refusing = [];
    expect(await answers.attach('otter', (await asked('google-chat', { thread: null })).id, ['fix.patch'])).toMatchObject({ status: 409, code: 'no-files-here' });
    expect(kept(await answers.attach('otter', (await asked('google-chat', { thread: null, passed: passedByApproval('entry-1') })).id, ['fix.patch']))).toEqual(['fix.patch']);
  });
});

describe('the folders of a conversation', () => {
  const session = '1c2d3e4f-0000-4000-8000-000000000001';
  const facts = { projectKey: null, harness: null, claudeSessionId: session } as const;
  const projects = () => join(process.env.OVERDECK_HOME!, 'projects.yaml');
  afterEach(() => rm(projects(), { force: true }));

  it('are its folder, its project and the two scratch folders of its Claude Code session', async () => {
    const root = join(getAgentTmpDir(), `claude-${process.getuid!()}`);
    const own = [join(root, 's', shortScratchName(session)), join(root, encodeClaudeProjectDir(project), session)];
    for (const folder of own) await mkdir(folder, { recursive: true });
    const real = await Promise.all(own.map((folder) => realpath(folder)));
    await writeFile(projects(), `projects:\n  web:\n    name: Web\n    path: ${scratch}\n`);
    expect(await answerFolders({ ...facts, cwd: project })).toEqual({ cwd: project, folders: [project, ...real] });
    expect(await answerFolders({ ...facts, cwd: project, projectKey: 'web' })).toEqual({ cwd: project, folders: [project, scratch, ...real] });
    expect(await answerFolders({ ...facts, cwd: project, harness: 'codex' })).toEqual({ cwd: project, folders: [project] });
    await rm(root, { recursive: true, force: true });
  });

  it('never are the home folder, one that holds it, or the whole disk', async () => {
    await mkdir(join(project, 'home'), { recursive: true });
    for (const cwd of ['/', project, join(project, 'home')]) expect((await answerFolders({ ...facts, claudeSessionId: null, cwd }, join(project, 'home'))).folders, cwd).toEqual([]);
    expect((await answerFolders({ ...facts, claudeSessionId: null, cwd: homedir() })).folders).toEqual([]);
  });
});
