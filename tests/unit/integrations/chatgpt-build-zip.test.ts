import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-6244 WI-4: the ChatGPT directory package ZIP builder.
const SCRIPT = fileURLToPath(new URL('../../../integrations/chatgpt/scripts/build-zip.mjs', import.meta.url));
const PACKAGE = fileURLToPath(new URL('../../../integrations/chatgpt/', import.meta.url));
const PACKAGE_FILES = ['plugin.json', 'mcp.json', 'assets/logo.svg', 'skills/overdeck/SKILL.md'];
const VERSION = (JSON.parse(readFileSync(join(PACKAGE, 'plugin.json'), 'utf-8')) as { version: string }).version;

function run(args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A repository root holding a copy of the real package's four files. */
function makeRoot(): { root: string; pkg: string } {
  const root = tempDir('chatgpt-zip-');
  const pkg = join(root, 'integrations', 'chatgpt');
  for (const file of PACKAGE_FILES) {
    mkdirSync(dirname(join(pkg, file)), { recursive: true });
    copyFileSync(join(PACKAGE, file), join(pkg, file));
  }
  return { root, pkg };
}

function editJson(path: string, edit: (json: Record<string, any>) => void) {
  const json = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, any>;
  edit(json);
  writeFileSync(path, JSON.stringify(json, null, 2));
}

interface ZipEntry {
  name: string;
  crc: number;
  data: Buffer;
}

/** Reads a stored-entry ZIP through its end-of-central-directory record and central directory. */
function readZip(zip: Buffer): ZipEntry[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    expect(zip.readUInt16LE(at + 10)).toBe(0); // stored
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localOffset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf-8');

    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localName = zip.readUInt16LE(localOffset + 26);
    const localExtra = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localName + localExtra;
    entries.push({ name, crc, data: zip.subarray(dataStart, dataStart + size) });

    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

describe('integrations/chatgpt/scripts/build-zip.mjs (PAN-6244)', () => {
  it('--check passes on the repository and writes nothing', () => {
    const before = existsSync(join(PACKAGE, 'dist')) ? readdirSync(join(PACKAGE, 'dist')) : null;

    const result = run(['--check']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('✓ integrations/chatgpt is valid (4 files)');
    const after = existsSync(join(PACKAGE, 'dist')) ? readdirSync(join(PACKAGE, 'dist')) : null;
    expect(after).toEqual(before);
  });

  it('writes a ZIP holding exactly the four package files, byte for byte', () => {
    const out = tempDir('chatgpt-zip-out-');

    const result = run(['--out', out]);

    expect(result.status, result.stderr).toBe(0);
    const zipPath = join(out, `overdeck-chatgpt-${VERSION}.zip`);
    expect(VERSION).toBe('1.0.0');
    expect(readdirSync(out)).toEqual([`overdeck-chatgpt-${VERSION}.zip`]);
    const entries = readZip(readFileSync(zipPath));
    expect(entries.map((e) => e.name)).toEqual(['assets/logo.svg', 'mcp.json', 'plugin.json', 'skills/overdeck/SKILL.md']);
    for (const entry of entries) {
      const source = readFileSync(join(PACKAGE, entry.name));
      expect(entry.data.equals(source), entry.name).toBe(true);
      expect(entry.crc, entry.name).toBe(crc32(source) >>> 0);
      expect(entry.name).not.toContain('SUBMISSION');
    }
  });

  it('two builds of the same files are byte-identical', () => {
    const first = tempDir('chatgpt-zip-a-');
    const second = tempDir('chatgpt-zip-b-');

    expect(run(['--out', first]).status).toBe(0);
    expect(run(['--out', second]).status).toBe(0);

    const name = `overdeck-chatgpt-${VERSION}.zip`;
    expect(readFileSync(join(first, name)).equals(readFileSync(join(second, name)))).toBe(true);
  });

  it('a package without its logo fails, names the file and writes no ZIP', () => {
    const { root, pkg } = makeRoot();
    rmSync(join(pkg, 'assets', 'logo.svg'));
    const out = tempDir('chatgpt-zip-out-');

    const result = run(['--root', root, '--out', out]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('assets/logo.svg');
    expect(readdirSync(out)).toEqual([]);
  });

  it('a demo_recording_url key in plugin.json fails and writes no ZIP', () => {
    const { root, pkg } = makeRoot();
    editJson(join(pkg, 'plugin.json'), (json) => {
      json['extensions']['com.openai']['review']['demo_recording_url'] = 'https://example.com/v';
    });
    const out = tempDir('chatgpt-zip-out-');

    const result = run(['--root', root, '--out', out]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('demo_recording_url');
    expect(readdirSync(out)).toEqual([]);
  });

  it('a headers key on the mcp.json server fails and writes no ZIP', () => {
    const { root, pkg } = makeRoot();
    editJson(join(pkg, 'mcp.json'), (json) => {
      json['mcpServers']['overdeck']['headers'] = { X: 'y' };
    });
    const out = tempDir('chatgpt-zip-out-');

    const result = run(['--root', root, '--out', out]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('headers');
    expect(readdirSync(out)).toEqual([]);
  });

  it('a fixture copy of the package passes --check', () => {
    const { root } = makeRoot();

    const result = run(['--check', '--root', root]);

    expect(result.status, result.stderr).toBe(0);
  });

  it('an unknown argument exits 2 with the usage line', () => {
    const result = run(['--bogus']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage: node integrations/chatgpt/scripts/build-zip.mjs [--check] [--root <dir>] [--out <dir>]');
  });
});
