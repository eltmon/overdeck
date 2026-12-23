import { test } from 'vitest';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { serve } from '../../../packages/xbrief/server.mjs';

const plan = '{"xBRIEFInfo":{"version":"0.8"},"plan":{"title":"Plan","status":"draft","items":[]}}\n';
async function start(t, editable, source = plan) {
  const scratch = resolve(import.meta.dirname, '../../../.tmp');
  await mkdir(scratch, { recursive: true });
  const path = join(await mkdtemp(join(scratch, 'viewer-')), 'test plan.json');
  await writeFile(path, source);
  const { server, url } = await serve(path, editable);
  t.onTestFinished(() => { server.close(); });
  const { revision } = await (await fetch(url + 'document')).json();
  const origin = new URL(url).origin;
  const save = (body, headers = {}) =>
    fetch(url + 'document', {
      method: 'PUT',
      headers: { origin, 'content-type': 'application/json', 'if-match': revision, ...headers },
      body,
    });
  return { path, url, save };
}

const source = plan;

test('view mode serves one file, refuses writes and does not serve arbitrary paths', async (t) => {
  const { path, url, save } = await start(t, false);
  assert.equal((await save(source)).status, 405);
  assert.equal((await fetch(url + 'package.json')).status, 404);
  assert.equal((await fetch(new URL('/document', url))).status, 404);
  assert.equal(await readFile(path, 'utf8'), source);
});

test('edit checks origin, revision and document before replacing the original', async (t) => {
  const { path, save } = await start(t, true);
  const updated = source.replace('Plan', 'Edited');
  assert.equal((await save(updated, { origin: 'https://example.org' })).status, 403);
  assert.equal((await save(updated, { 'if-match': 'old' })).status, 409);
  assert.equal((await save('{}')).status, 400);
  assert.equal((await save(source.trim())).status, 200);
  assert.equal(await readFile(path, 'utf8'), source);
  assert.equal((await save(updated)).status, 200);
  assert.equal((await save(source)).status, 409);
  assert.equal(await readFile(path, 'utf8'), updated);
});

test('a competing write survives an edit', async (t) => {
  const { path, save } = await start(t, true);
  const other = source.replace('Plan', 'Someone else');
  await writeFile(path, other);
  assert.equal((await save(source.replace('Plan', 'Edited'))).status, 409);
  assert.equal(await readFile(path, 'utf8'), other);
});

/** `fetch` cannot set Host, so send it by hand. */
function withHost(url, host) {
  const { hostname, port, pathname } = new URL(url);
  return new Promise((done, fail) => {
    request({ hostname, port, path: pathname, headers: { host } }, (res) => {
      res.resume();
      done(res.statusCode);
    })
      .on('error', fail)
      .end();
  });
}

test('answers only its own loopback host, so a rebound DNS name reads nothing', async (t) => {
  const { url } = await start(t, true);
  const { host, port, hostname } = new URL(url);
  assert.equal(hostname, '127.0.0.1');
  assert.equal(await withHost(url + 'document', host), 200);
  for (const other of ['attacker.example:' + port, 'localhost:' + port, '127.0.0.1'])
    assert.equal(await withHost(url + 'document', other), 404, other);
});

test('serves the document and named assets only, and the page may contact nothing else', async (t) => {
  const { url } = await start(t, false);
  for (const path of ['../package.json', '%2e%2e/package.json', 'server.mjs', 'test%20plan.json', 'dist/app.js'])
    assert.equal((await fetch(url + path)).status, 404, path);
  for (const method of ['PUT', 'POST', 'PATCH', 'DELETE'])
    assert.equal((await fetch(url + 'document', { method })).status, 405, method);
  const policy = (await fetch(url + 'document')).headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /connect-src 'self'/);
});

test('reloading the page after a conflict loads the new file and can save again', async (t) => {
  const { path, url, save } = await start(t, true);
  const other = source.replace('Plan', 'Someone else');
  await writeFile(path, other);
  assert.equal((await save(source.replace('Plan', 'Edited'))).status, 409);
  const reloaded = await (await fetch(url + 'document')).json();
  assert.equal(reloaded.source, other);
  const merged = other.replace('Someone else', 'Merged');
  assert.equal((await save(merged, { 'if-match': reloaded.revision })).status, 200);
  assert.equal(await readFile(path, 'utf8'), merged);
});

test('a save keeps the file mode, leaves no temporary file and refuses a hard link', async (t) => {
  const { path, url, save } = await start(t, true);
  await chmod(path, 0o664);
  const updated = source.replace('Plan', 'Edited');
  assert.equal((await save(updated)).status, 200);
  assert.equal((await stat(path)).mode & 0o777, 0o664);
  assert.deepEqual(await readdir(dirname(path)), ['test plan.json']);
  await link(path, join(dirname(path), 'other.json'));
  const { revision } = await (await fetch(url + 'document')).json();
  assert.equal((await save(source, { 'if-match': revision })).status, 409);
  assert.equal(await readFile(path, 'utf8'), updated);
});

test('an unknown version opens read only even in edit mode', async (t) => {
  const future = source.replace('0.8', '0.9');
  const { path, url, save } = await start(t, true, future);
  assert.equal((await (await fetch(url + 'document')).json()).editable, false);
  assert.equal((await save(future.replace('Plan', 'Edited'))).status, 405);
  assert.equal(await readFile(path, 'utf8'), future);
});
