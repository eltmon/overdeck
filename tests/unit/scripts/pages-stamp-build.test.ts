import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-6679: pages-stamp-build.sh writes a <meta name="build-sha"> tag into
// the staged copy of the token spend report, right after the first line
// that opens <head>. It refuses (exit 1) when the file already carries a
// build-sha tag or has no <head> line, and validates its arguments (exit 2)
// before touching the file at all.
const SCRIPT_SOURCE = new URL('../../../scripts/pages-stamp-build.sh', import.meta.url);
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011121314';
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pages-stamp-build-'));
  tempRoots.push(root);
  return root;
}

function writeHtml(root: string, name: string, content: string): string {
  const file = join(root, name);
  writeFileSync(file, content);
  return file;
}

function runScript(args: string[]): { ok: boolean; status: number; output: string } {
  try {
    const output = execFileSync('bash', [SCRIPT_SOURCE.pathname, ...args], { encoding: 'utf-8' });
    return { ok: true, status: 0, output };
  } catch (error: any) {
    return {
      ok: false,
      status: typeof error.status === 'number' ? error.status : 1,
      output: [error.stdout ?? '', error.stderr ?? ''].join('\n'),
    };
  }
}

const PAGE_WITH_HEAD = ['<!DOCTYPE html>', '<html>', '<head>', '<title>Spend report</title>', '</head>', '</html>', ''].join(
  '\n',
);

const PAGE_ALREADY_STAMPED = [
  '<!DOCTYPE html>',
  '<html>',
  '<head>',
  '<meta name="build-sha" content="0000000000000000000000000000000000000000">',
  '</head>',
  '</html>',
  '',
].join('\n');

const PAGE_WITHOUT_HEAD = ['<!DOCTYPE html>', '<html>', '<body>Spend report</body>', '</html>', ''].join('\n');

describe('pages-stamp-build.sh', () => {
  it('stamps a file whose line 3 is <head> with exactly one build-sha tag', () => {
    const root = makeRoot();
    const file = writeHtml(root, 'index.html', PAGE_WITH_HEAD);

    const result = runScript([file, SHA]);

    expect(result.status).toBe(0);
    expect(result.output).toContain(`pages-stamp-build: stamped ${file} with ${SHA}`);
    const lines = readFileSync(file, 'utf-8').split('\n');
    expect(lines[2]).toBe('<head>');
    expect(lines[3]).toBe(`<meta name="build-sha" content="${SHA}">`);
    const occurrences = lines.filter((line) => line.includes('name="build-sha"')).length;
    expect(occurrences).toBe(1);
  });

  it('exits 1 and leaves the file unchanged when it already has a build-sha tag', () => {
    const root = makeRoot();
    const file = writeHtml(root, 'index.html', PAGE_ALREADY_STAMPED);

    const result = runScript([file, SHA]);

    expect(result.ok).toBe(false);
    expect(result.status).toBe(1);
    expect(result.output).toContain('already has a build-sha tag');
    expect(readFileSync(file, 'utf-8')).toBe(PAGE_ALREADY_STAMPED);
  });

  it('exits 2 for a short or uppercase SHA without touching the file', () => {
    const root = makeRoot();
    const file = writeHtml(root, 'index.html', PAGE_WITH_HEAD);

    const short = runScript([file, 'abc123']);
    expect(short.ok).toBe(false);
    expect(short.status).toBe(2);
    expect(short.output).toContain('not a 40-character lowercase commit SHA');
    expect(readFileSync(file, 'utf-8')).toBe(PAGE_WITH_HEAD);

    const uppercase = runScript([file, SHA.toUpperCase()]);
    expect(uppercase.ok).toBe(false);
    expect(uppercase.status).toBe(2);
    expect(uppercase.output).toContain('not a 40-character lowercase commit SHA');
    expect(readFileSync(file, 'utf-8')).toBe(PAGE_WITH_HEAD);
  });

  it('exits 1 and leaves the file unchanged when there is no <head> tag', () => {
    const root = makeRoot();
    const file = writeHtml(root, 'index.html', PAGE_WITHOUT_HEAD);

    const result = runScript([file, SHA]);

    expect(result.ok).toBe(false);
    expect(result.status).toBe(1);
    expect(result.output).toContain(`no <head> tag in ${file}`);
    expect(readFileSync(file, 'utf-8')).toBe(PAGE_WITHOUT_HEAD);
  });
});
