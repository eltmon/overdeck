/** PAN-7177: a real `vite build` leaves a gzip copy beside each script. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { build } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compressAssets } from '../compressAssets';

let root = '';
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'overdeck-compress-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const buildPage = (script: string) => {
  writeFileSync(join(root, 'index.html'), '<script type="module" src="./main.js"></script>');
  writeFileSync(join(root, 'main.js'), script);
  return build({ root, configFile: false, logLevel: 'silent', plugins: [compressAssets()] });
};

describe('compressAssets', () => {
  it('writes the copy into the folder that the build wrote', async () => {
    await buildPage(`document.title = ${JSON.stringify('many words '.repeat(300))};`);
    const files = readdirSync(join(root, 'dist', 'assets'));
    const script = files.find((name) => name.endsWith('.js'))!;
    expect(files).toContain(`${script}.gz`);
    const read = (name: string) => readFileSync(join(root, 'dist', 'assets', name));
    expect(gunzipSync(read(`${script}.gz`))).toEqual(read(script));
  });

  it('fails the build when nothing was compressed', async () => {
    await expect(buildPage('document.title = "x";')).rejects.toThrow('no script or stylesheet to compress');
  });
});
