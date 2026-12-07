import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, zipSync, type Zippable } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isSafeArchiveEntryName, readBrowserExtensionArchive, writeBrowserExtensionArchive } from '../archive.js';
import { extensionIdFromPublicKey, verifyCrx3 } from '../crx.js';
import { BrowserExtensionError } from '../errors.js';
import { buildTestCrx, generateCrxTestKey, type CrxTestKey } from './crx-fixture.js';

// PAN-6048 WI-5: CRX3 verification and the safe archive reader.

/** A raw zip with one entry whose name fflate's zipSync would not write as is. */
function zipWithEntryName(name: string, body: string): Uint8Array {
  const placeholder = 'p'.repeat(Buffer.byteLength(name));
  const zip = Buffer.from(zipSync({ [placeholder]: strToU8(body) }, { level: 0 }));
  // The name appears twice: in the local file header and in the central directory.
  let at = zip.indexOf(placeholder);
  while (at !== -1) {
    zip.write(name, at, 'utf8');
    at = zip.indexOf(placeholder, at + 1);
  }
  return zip;
}

const ARCHIVE = Buffer.from(
  zipSync({ 'manifest.json': strToU8(JSON.stringify({ manifest_version: 3, name: 'Probe', version: '1' })), 'js/worker.js': strToU8('1') }),
);

function expectFailure(run: () => unknown, code: BrowserExtensionError['code']): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BrowserExtensionError);
  expect((caught as BrowserExtensionError).code).toBe(code);
}

describe('verifyCrx3', () => {
  let developer: CrxTestKey;

  beforeEach(() => {
    developer = generateCrxTestKey('rsa');
  });

  it('returns the id, the key in base64 and the archive of a valid CRX', () => {
    const crx = buildTestCrx({ archive: ARCHIVE, developerKey: developer, signers: [developer] });
    const id = extensionIdFromPublicKey(developer.publicKeyDer);
    const verified = verifyCrx3(crx, { expectedExtensionId: id, requirePublisherProof: false });
    expect(verified.extensionId).toBe(id);
    expect(verified.extensionId).toMatch(/^[a-p]{32}$/);
    expect(verified.keyBase64).toBe(developer.publicKeyDer.toString('base64'));
    expect(Buffer.compare(verified.archive, ARCHIVE)).toBe(0);
  });

  it('accepts an ECDSA developer proof', () => {
    const ec = generateCrxTestKey('ecdsa');
    const crx = buildTestCrx({ archive: ARCHIVE, developerKey: ec, signers: [ec] });
    expect(verifyCrx3(crx, { expectedExtensionId: extensionIdFromPublicKey(ec.publicKeyDer), requirePublisherProof: false }).extensionId).toBe(
      extensionIdFromPublicKey(ec.publicKeyDer),
    );
  });

  it('refuses a CRX whose archive byte was flipped with crx_signature', () => {
    const crx = buildTestCrx({ archive: ARCHIVE, developerKey: developer, signers: [developer] });
    const last = crx.length - 1;
    crx[last] = (crx[last] ?? 0) ^ 0xff;
    expectFailure(() => verifyCrx3(crx, { expectedExtensionId: extensionIdFromPublicKey(developer.publicKeyDer), requirePublisherProof: false }), 'crx_signature');
  });

  it('refuses a CRX for another id, one signed only by a stranger and one without the store proof', () => {
    const stranger = generateCrxTestKey('rsa');
    const id = extensionIdFromPublicKey(developer.publicKeyDer);
    const crx = buildTestCrx({ archive: ARCHIVE, developerKey: developer, signers: [developer] });
    expectFailure(() => verifyCrx3(crx, { expectedExtensionId: extensionIdFromPublicKey(stranger.publicKeyDer), requirePublisherProof: false }), 'crx_invalid');
    const strangerSigned = buildTestCrx({ archive: ARCHIVE, developerKey: developer, signers: [stranger] });
    expectFailure(() => verifyCrx3(strangerSigned, { expectedExtensionId: id, requirePublisherProof: false }), 'crx_signature');
    expectFailure(() => verifyCrx3(crx, { expectedExtensionId: id, requirePublisherProof: true }), 'crx_signature');
  });

  it('refuses a proof whose tag does not match its key and a file that is not a CRX', () => {
    const id = extensionIdFromPublicKey(developer.publicKeyDer);
    const mislabeled = buildTestCrx({ archive: ARCHIVE, developerKey: developer, signers: [developer], tagFor: () => 3 });
    expectFailure(() => verifyCrx3(mislabeled, { expectedExtensionId: id, requirePublisherProof: false }), 'crx_signature');
    expectFailure(() => verifyCrx3(Buffer.from(ARCHIVE), { expectedExtensionId: id, requirePublisherProof: false }), 'crx_invalid');
  });
});

describe('readBrowserExtensionArchive', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6048-archive-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads files and writes them under the folder', async () => {
    const entries = readBrowserExtensionArchive(ARCHIVE);
    expect(entries.map((entry) => entry.path).sort()).toEqual(['js/worker.js', 'manifest.json']);
    await writeBrowserExtensionArchive(entries, dir);
    expect(await readFile(join(dir, 'js', 'worker.js'), 'utf8')).toBe('1');
  });

  it('refuses a ../ entry with archive_unsafe', () => {
    expectFailure(() => readBrowserExtensionArchive(zipWithEntryName('../x', 'escape')), 'archive_unsafe');
    expectFailure(() => readBrowserExtensionArchive(zipWithEntryName('/abs', 'escape')), 'archive_unsafe');
  });

  it('refuses more than 20,000 entries with archive_too_large', () => {
    const files: Zippable = {};
    for (let index = 0; index <= 20_000; index++) files[`f${index}`] = new Uint8Array(0);
    expectFailure(() => readBrowserExtensionArchive(zipSync(files, { level: 0 })), 'archive_too_large');
  });

  it('refuses bytes that are not a zip with crx_invalid', () => {
    expectFailure(() => readBrowserExtensionArchive(Buffer.from('not a zip at all, just text')), 'crx_invalid');
  });

  it('names safe and unsafe entries', () => {
    expect(isSafeArchiveEntryName('a/b.js')).toBe(true);
    expect(isSafeArchiveEntryName('a/')).toBe(true);
    for (const name of ['', '../x', 'a/../b', '/x', 'C:x', 'a\\b', 'a//b', './a', 'a\0b']) {
      expect(isSafeArchiveEntryName(name), name).toBe(false);
    }
  });
});
