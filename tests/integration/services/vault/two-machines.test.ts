/** `pan vault` on two computers with the vault on overdeck.ai, against the real Worker (PAN-4297 WI-6). */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinCommand } from '../../../../src/cli/commands/vault/join.js';
import { listCommand } from '../../../../src/cli/commands/vault/list.js';
import { resumeCommand } from '../../../../src/cli/commands/vault/resume.js';
import { rotateKeyCommand } from '../../../../src/cli/commands/vault/rotate-key.js';
import { saveCommand } from '../../../../src/cli/commands/vault/save.js';
import { setupCommand } from '../../../../src/cli/commands/vault/setup.js';
import { GENERATED_PASSPHRASE_PREFIX, type CliIo } from '../../../../src/cli/commands/vault/shared.js';
import { statusCommand } from '../../../../src/cli/commands/vault/status.js';
import { syncCommand } from '../../../../src/cli/commands/vault/sync.js';
import { writeAccount } from '../../../../src/lib/account/store.js';
import { decodeChunk, readSessionRecord, refName, type SessionRecord } from '../../../../src/lib/vault/format.js';
import { joinVault } from '../../../../src/lib/vault/join-core.js';
import { listOwned, readListCache } from '../../../../src/lib/vault/local-index.js';
import { openVaultContext } from '../../../../src/lib/vault/open.js';
import { accountFor } from '../../../helpers/vault/hosted-machine.ts';
import { FREE_ENTITLEMENT, startVaultWorker, type VaultWorker } from '../../../helpers/vault/vault-worker.ts';
import { Fixture, captureIo, runCli, type CapturedIo } from '../../../unit/cli/vault/helpers.js';

const BACKEND = 'overdeck://vault';
const TITLE = 'Quokka migrates the lighthouse ledger';
const PROJECT = 'lighthouse-ledger-quokka';
const LINE_TEXT = 'the tide tables mention a purple heron at 04:17';
const GONE = `The vault on overdeck.ai is empty now. To start again with this computer's key, run: pan vault setup ${BACKEND}`;
const day = (iso: string) => Date.parse(`${iso}T12:00:00Z`);

/** One request without its Authorization header, in latin1 so that every byte can be searched. */
const sent: string[] = [];
let vaultDown = false;
/** The next commit reaches the vault, and its answer does not come back. */
let loseAnswer = false;
/** The next commit comes after a write of the computer with this token, and the pull after it fails. */
let overtakenBy: string | null = null;
let failNextPull = false;
const realFetch = globalThis.fetch;

let worker: VaultWorker;
let fx: Fixture;
let users = 0;
const originalUrl = process.env.OVERDECK_VAULT_URL;

beforeAll(async () => {
  worker = await startVaultWorker();
  process.env.OVERDECK_VAULT_URL = worker.url;
}, 60_000);
afterAll(async () => {
  if (originalUrl === undefined) delete process.env.OVERDECK_VAULT_URL;
  else process.env.OVERDECK_VAULT_URL = originalUrl;
  await worker?.dispose();
});
beforeEach(() => {
  fx = new Fixture();
  sent.length = 0;
  vaultDown = false;
  loseAnswer = false;
  overtakenBy = null;
  failNextPull = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (vaultDown) throw new TypeError('fetch failed');
    const headers = [...new Headers(init?.headers)].filter(([name]) => name !== 'authorization');
    const body = init?.body === undefined ? '' : Buffer.from(init.body as Uint8Array).toString('latin1');
    sent.push(`${init?.method} ${String(input)} ${JSON.stringify(headers)} ${body}`);
    if (failNextPull && init?.method === 'GET' && new URL(String(input)).pathname === '/v1/refs') {
      failNextPull = false;
      throw new TypeError('fetch failed');
    }
    if (overtakenBy !== null && init?.method === 'POST' && body.includes('"commit":true')) {
      const token = overtakenBy;
      overtakenBy = null;
      const op = { name: `r/${'c'.repeat(40)}`, expected: null, value: Buffer.from('of another computer').toString('base64') };
      const other = await realFetch(input, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ batchId: randomUUID(), part: 0, ops: [op], commit: true }),
      });
      expect(other.status).toBe(200);
      failNextPull = true;
    }
    const res = await realFetch(input, init);
    if (loseAnswer && init?.method === 'POST') {
      loseAnswer = false;
      throw new TypeError('fetch failed');
    }
    return res;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  fx.cleanup();
});

/** The computers of one new account; `use` makes one of them the present one. */
async function computers(...names: string[]) {
  const account = ++users;
  const tokens = new Map<string, string>();
  const numbers = names.map((_, index) => account * 10 + index);
  for (const [index, name] of names.entries()) {
    tokens.set(name, await worker.setUser(numbers[index]!, { userId: `account-${account}`, githubId: account }));
  }
  return {
    tokenOf: (name: string) => tokens.get(name)!,
    async use(name: string, signedIn = true) {
      const { home, overdeckHome } = fx.useMachine(name);
      if (!existsSync(join(overdeckHome, 'environment-id.json'))) {
        mkdirSync(overdeckHome, { recursive: true });
        const environmentId = `00000000-0000-4000-8000-${tokens.get(name)!.slice(-12)}`;
        writeFileSync(join(overdeckHome, 'environment-id.json'), JSON.stringify({ v: 1, environmentId, label: `computer-of-${name}`, createdAt: '2026-12-30T00:00:00.000Z' }));
      }
      if (signedIn) await writeAccount(accountFor(tokens.get(name)!, account));
      return { home, vault: join(overdeckHome, 'vault') };
    },
    /** Another vault behind the same sign-ins: what the deletion after a lapse leaves. */
    async empty() {
      for (const number of numbers) await worker.setUser(number, { userId: `emptied-${account}` });
    },
    async entitle(change: Partial<typeof FREE_ENTITLEMENT>) {
      for (const number of numbers) await worker.setUser(number, { entitlement: { ...FREE_ENTITLEMENT, ...change } });
    },
  };
}

async function cli(command: (io: CliIo) => Promise<unknown>): Promise<CapturedIo & { code: number }> {
  const io = captureIo();
  const code = await runCli(() => command(io));
  return Object.assign(io, { code });
}

const phraseOf = (io: CapturedIo) => io.stdout.find((line) => line.trim().split(' ').length === 24)?.trim();
const passphraseOf = (io: CapturedIo) => io.stdout.find((line) => line.startsWith(GENERATED_PASSPHRASE_PREFIX))!.slice(GENERATED_PASSPHRASE_PREFIX.length);
const setup = () => cli((io) => setupCommand(BACKEND, { generatePassphrase: true }, io));
const sync = () => cli((io) => syncCommand({}, io));

function fileWith(name: string, text: string): string {
  const path = join(fx.root, name);
  writeFileSync(path, text);
  return path;
}
const joinWith = (passphrase: string) => cli((io) => joinCommand(BACKEND, { passphraseFile: fileWith('passphrase.txt', passphrase) }, io));

/** A transcript of this conversation; `say` adds a line. */
function conversation(id: string, first: string) {
  const cwd = join(fx.root, PROJECT);
  mkdirSync(cwd, { recursive: true });
  const session = `e2e00000-0000-4000-8000-${id.padStart(12, '0')}`;
  const path = join(fx.root, `${session}.jsonl`);
  const say = (text: string) => appendFileSync(path, `${JSON.stringify({ type: 'user', sessionId: session, cwd, message: { role: 'user', content: text } })}\n`);
  say(first);
  return { path, session, cwd, say, save: () => cli((io) => saveCommand(path, {}, io)) };
}

/** The files that a setup or join writes only when it succeeds, as far as they are there. */
const enabledFiles = (vault: string) => ['key', 'config.json'].filter((name) => existsSync(join(vault, name)));

/** What the vault holds of the conversation that this computer saves from `path`. */
async function savedText(path: string): Promise<string[]> {
  const opened = await openVaultContext();
  if (opened.status !== 'open') throw new Error(opened.status);
  const { store, keys } = opened.vault;
  const name = refName('record', (await listOwned())[path]!.vaultId, keys.K_ref);
  const record = (await readSessionRecord(name, (await store.readRef(name))!.value, keys)) as SessionRecord;
  const lines: string[] = [];
  for (const id of record.log) lines.push(...(await decodeChunk((await store.getObject(id))!, id, keys)).lines);
  return lines.map((line) => JSON.parse(line).message.content);
}

describe('pan vault with overdeck://vault', () => {
  it('sets up, joins, resumes and rotates, and sends nothing readable', { timeout: 60_000 }, async () => {
    const { use } = await computers('ada', 'bob');

    const signedOut = await use('ada', false);
    const refused = await setup();
    expect(refused.code).toBe(1);
    expect(refused.stderr).toEqual(['This computer is not signed in to overdeck.ai. Run: pan account login']);
    expect(enabledFiles(signedOut.vault)).toEqual([]);

    const ada = await use('ada');
    const created = await setup();
    expect(created.code).toBe(0);
    const phrase = phraseOf(created)!;
    const passphrase = passphraseOf(created);
    const key = readFileSync(join(ada.vault, 'key'));
    expect((await setup()).stdout[0]).toContain('already set up');

    const talk = conversation('1', TITLE);
    talk.say(LINE_TEXT);
    expect((await talk.save()).code).toBe(0);
    expect((await sync()).code).toBe(0);
    const { vaultId } = (await readListCache())[0]!;

    const bob = await use('bob');
    const wrong = await joinWith('wrong-horse-battery-staple');
    expect(wrong.code).toBe(1);
    expect(enabledFiles(bob.vault)).toEqual([]);
    expect((await joinWith(passphrase)).stdout).toContain('1 saved conversation(s) listed.');
    expect((await cli((io) => listCommand({}, io))).stdout.join('\n')).toContain(TITLE);

    const checkout = join(fx.root, 'checkout-of-bob');
    mkdirSync(checkout);
    expect((await cli((io) => resumeCommand(vaultId, { launch: false, cwd: checkout }, io))).code).toBe(0);
    const projects = join(bob.home, '.claude', 'projects');
    const folder = join(projects, readdirSync(projects)[0]!);
    expect(readFileSync(join(folder, readdirSync(folder)[0]!), 'utf8')).toContain(LINE_TEXT);

    await use('ada');
    const rotated = await cli((io) => rotateKeyCommand({ yes: true, generatePassphrase: true }, io));
    expect(rotated.stdout[0]).toBe(`Vault key rotated for ${BACKEND}: 1 conversation(s) and 2 machine(s) re-encrypted.`);
    await use('bob');
    expect((await sync()).stderr[0]).toContain('retired by a key rotation');
    const rejoined = await joinWith(passphraseOf(rotated));
    expect(rejoined.code).toBe(0);
    expect((await sync()).code).toBe(0);

    // Every byte that left the computers, and what the refs of a batch decode to.
    const everything = sent.flatMap((request) => [request, ...[...request.matchAll(/"value":"([^"]+)"/g)].map(([, value]) => Buffer.from(value!, 'base64').toString('latin1'))]).join('\n');
    expect(sent.length).toBeGreaterThan(20);
    for (const needle of [
      TITLE, LINE_TEXT, 'purple heron', PROJECT, talk.cwd, talk.path, talk.session, fx.root, vaultId, 'computer-of-ada', 'computer-of-bob',
      phrase, phraseOf(rotated)!, passphrase, passphraseOf(rotated),
      ...[key, readFileSync(join(ada.vault, 'key'))].flatMap((bytes) => [bytes.toString('latin1'), bytes.toString('hex'), bytes.toString('base64')]),
    ]) {
      expect(everything.includes(needle), needle).toBe(false);
    }
  });

  it('a full vault refuses the save, and the records of the other computer still arrive', { timeout: 60_000 }, async () => {
    const { use, entitle } = await computers('ada', 'bob');
    await use('ada');
    const passphrase = passphraseOf(await setup());
    const talk = conversation('2', 'first of ada');
    expect((await talk.save()).code).toBe(0);
    await use('bob');
    await joinWith(passphrase);
    expect((await conversation('3', 'news from bob').save()).code).toBe(0);

    // Two objects, each counted with 8 KiB.
    await entitle({ storageBytesCap: 16 * 1024 });
    await use('ada');
    talk.say('second of ada');
    const full = await sync();
    expect(full.code).toBe(1);
    expect(full.stderr).toHaveLength(1);
    expect(full.stderr[0]).toMatch(/^Your vault on overdeck\.ai is full \(16\.0 KB of 16\.0 KB\)\. Nothing was deleted/);
    expect((await readListCache()).map((row) => row.title)).toContain('news from bob');
  });

  it('after the vault was emptied, setup and sync save each conversation from its first line', { timeout: 60_000 }, async () => {
    const { use, empty } = await computers('ada', 'bob');
    await use('ada');
    const passphrase = passphraseOf(await setup());
    const ofAda = conversation('4', 'ada one');
    await ofAda.save();
    const idle = conversation('5', 'ada idle');
    await idle.save();
    await use('bob');
    await joinWith(passphrase);
    const ofBob = conversation('6', 'bob one');
    await ofBob.save();
    await empty();

    ofBob.say('bob two');
    const gone = await sync();
    expect(gone.code).toBe(1);
    expect(gone.stderr).toEqual([GONE]);
    const again = await sync();
    expect(again.code).toBe(1);
    expect(again.stderr).toEqual([GONE, 'If you signed in with another account, sign in again with pan account login.']);

    // Ada has not heard of it, and creates the vault with the key that is already there.
    await use('ada');
    const restarted = await setup();
    expect(restarted.code).toBe(0);
    expect(restarted.stdout[0]).toContain('Session Vault enabled for computer-of-ada');
    expect(phraseOf(restarted)).toBeUndefined();
    ofAda.say('ada two');
    expect((await sync()).code).toBe(0);
    expect(await savedText(ofAda.path)).toEqual(['ada one', 'ada two']);
    expect(await savedText(idle.path)).toEqual(['ada idle']);

    // Bob needs no setup: the vault has their key again.
    await use('bob');
    expect((await sync()).code).toBe(0);
    expect(await savedText(ofBob.path)).toEqual(['bob one', 'bob two']);
  });

  it('a lost answer leaves each line once in the vault and in a resumed conversation', { timeout: 60_000 }, async () => {
    const { use } = await computers('ada', 'bob');
    await use('ada');
    const passphrase = passphraseOf(await setup());
    const synced = conversation('9', 'one');
    const grown = conversation('10', 'one');
    for (const talk of [synced, grown]) {
      await talk.save();
      talk.say('two');
      loseAnswer = true;
      expect((await talk.save()).stdout[0]).toContain('offline');
    }
    grown.say('three');
    expect((await grown.save()).code).toBe(0);
    expect((await grown.save()).code).toBe(0);
    expect((await sync()).code).toBe(0);
    expect(await savedText(synced.path)).toEqual(['one', 'two']);
    expect(await savedText(grown.path)).toEqual(['one', 'two', 'three']);
    const { vaultId } = (await listOwned())[synced.path]!;

    const bob = await use('bob');
    await joinWith(passphrase);
    const checkout = join(fx.root, 'checkout');
    mkdirSync(checkout);
    expect((await cli((io) => resumeCommand(vaultId, { launch: false, cwd: checkout }, io))).code).toBe(0);
    const projects = join(bob.home, '.claude', 'projects');
    const folder = join(projects, readdirSync(projects)[0]!);
    const resumed = readFileSync(join(folder, readdirSync(folder)[0]!), 'utf8').trim().split('\n');
    expect(resumed.map((line) => JSON.parse(line).message.content)).toEqual(['one', 'two']);
  });

  it('a join that fails leaves the mirror of another join', { timeout: 60_000 }, async () => {
    const { use } = await computers('ada', 'bob');
    await use('ada');
    const passphrase = passphraseOf(await setup());
    expect((await conversation('12', TITLE).save()).code).toBe(0);

    await use('bob');
    const failed = await joinVault({
      url: BACKEND,
      secret: async () => {
        expect((await joinWith(passphrase)).code).toBe(0);
        return { kind: 'passphrase', value: 'wrong-horse-battery-staple' };
      },
    });
    expect(failed).toMatchObject({ status: 'error', code: 'wrong-passphrase' });

    sent.length = 0;
    expect((await openVaultContext()).status).toBe('open');
    expect(sent).toEqual([]);
    expect((await sync()).code).toBe(0);
    expect((await readListCache()).map((row) => row.title)).toEqual([TITLE]);
  });

  it('a rotation whose pull fails needs no new join', { timeout: 60_000 }, async () => {
    const { use, tokenOf } = await computers('ada', 'bob');
    await use('ada');
    await setup();
    expect((await conversation('11', TITLE).save()).code).toBe(0);

    overtakenBy = tokenOf('bob');
    const rotated = await cli((io) => rotateKeyCommand({ yes: true, generatePassphrase: true }, io));
    expect(rotated.code).toBe(0);
    expect([overtakenBy, failNextPull]).toEqual([null, false]);

    const synced = await sync();
    expect(synced.stderr).toEqual([]);
    expect(synced.code).toBe(0);
    expect((await cli((io) => listCommand({}, io))).stdout.join('\n')).toContain(TITLE);
  });

  it('a computer without a free place can join and read', { timeout: 60_000 }, async () => {
    const { use } = await computers('ada', 'bob', 'cleo');
    await use('ada');
    const passphrase = passphraseOf(await setup());
    await conversation('7', 'for all to read').save();
    await use('bob');
    await joinWith(passphrase);
    await use('cleo');
    const joined = await joinWith(passphrase);
    expect(joined.code).toBe(0);
    expect(joined.stdout).toContain('1 saved conversation(s) listed.');
    expect(joined.stderr[0]).toMatch(/^2 computers already save to this vault\. This one can still read it\./);
  });

  it('shows storage, places and the end of a plan in the status', { timeout: 60_000 }, async () => {
    const { use, entitle } = await computers('ada');
    await use('ada');
    await setup();
    await conversation('8', 'something').save();
    const status = (json = false) => cli((io) => statusCommand({ json }, io));

    const lines = (await status()).stdout;
    expect(lines).toContain('Storage:        8.0 KB of 1.00 GB');
    expect(lines).toContain('Saving machines: 1 of 2');
    expect(lines.join('\n')).not.toContain('Your plan ended');

    const lapse = { lapsedAt: day('2026-11-01'), graceEndsAt: day('2026-12-01'), deletesAt: day('2026-12-31') };
    await entitle({ vaultMaxMachines: null, lapse });
    const lapsed = (await status()).stdout;
    expect(lapsed).toContain('Saving machines: 1');
    expect(lapsed).toContain('Your plan ended on 2026-11-01. If the vault is still over 1.00 GB on 2026-12-31, it is deleted.');
    expect(JSON.parse((await status(true)).stdout[0]!).hosted).toMatchObject({ usedBytes: 8192, machines: { used: 1, max: null }, lapse });

    vaultDown = true;
    const offline = await status();
    expect(offline.code).toBe(0);
    expect(offline.stdout).toContain('Storage:        unknown (offline)');
    expect(JSON.parse((await status(true)).stdout[0]!).hosted).toBeNull();
  });

  it('refuses another address before any request', async () => {
    const { use } = await computers('ada');
    const { vault } = await use('ada');
    const other = await cli((io) => setupCommand('overdeck://evil.example', {}, io));
    expect(other.code).toBe(1);
    expect(other.stderr).toEqual([`The only vault address on overdeck.ai is ${BACKEND}.`]);
    expect(sent).toEqual([]);
    expect(existsSync(join(vault, 'key'))).toBe(false);
  });
});
