// One process serves one selected document. A URL never determines a filesystem path.
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { readFile, open, rename, unlink, lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { once } from 'node:events';
import { canSave, parse, validate } from './model.mjs';

const revision = (bytes) => createHash('sha256').update(bytes).digest('hex');
const read = async (path) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path));
const assets = new Map([
  ['', 'text/html'],
  ['app.js', 'text/javascript'],
  ['style.css', 'text/css'],
  ['Geist.woff2', 'font/woff2'],
  ['GeistMono.woff2', 'font/woff2'],
]);
const problem = (code, message) => Object.assign(new Error(message), { status: code });

async function replace(path, text, expected) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1) throw problem(409, 'File changed or linked. Export a copy instead.');
  const tmp = join(dirname(path), '.xbrief-' + randomUUID() + '.tmp');
  const out = await open(tmp, 'wx', 0o600);
  try {
    try {
      await out.writeFile(text);
      await out.chmod(stat.mode & 0o777);
      await out.sync();
    } finally {
      await out.close();
    }
    if (revision(await readFile(path)) !== expected)
      throw problem(409, 'The file changed on disk. Export a copy to preserve your draft.');
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

export async function serve(file, editable = false) {
  const path = await realpath(file);
  if (!(await lstat(path)).isFile()) throw Error('Select a regular xBRIEF JSON file.');
  const doc = parse(await read(path));
  // A version this package does not know is shown, never written.
  editable = editable && canSave(doc);
  const prefix = '/' + randomUUID() + '/';
  let origin,
    busy = false;
  const server = createServer(async (req, res) => {
    const reply = (status, body, type = 'text/plain') => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(body);
    };
    try {
      if ('http://' + req.headers.host !== origin || !req.url.startsWith(prefix))
        return reply(404, 'Not found');
      const key = req.url.slice(prefix.length);
      if (req.method === 'GET' && assets.has(key))
        return reply(
          200,
          await readFile(new URL('./dist/' + (key || 'index.html'), import.meta.url)),
          assets.get(key),
        );
      if (key !== 'document') return reply(404, 'Not found');
      // Read the file for every load, so reloading the page shows what is on disk now.
      if (req.method === 'GET') {
        const source = await read(path);
        return reply(
          200,
          JSON.stringify({ source, filename: basename(path), editable, revision: revision(source) }),
          'application/json',
        );
      }
      if (req.method !== 'PUT' || !editable) return reply(405, 'Read-only');
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json')
        return reply(403, 'Invalid save request');
      if (busy) return reply(409, 'Another save is running. Try again.');
      busy = true;
      try {
        const original = await read(path);
        if (req.headers['if-match'] !== revision(original))
          throw problem(409, 'The file changed on disk. Export a copy to preserve your draft.');
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          if ((size += c.length) > Math.max(16777216, Buffer.byteLength(original) * 4))
            throw problem(413, 'Document too large. Export a copy.');
          chunks.push(c);
        }
        const candidate = Buffer.concat(chunks).toString('utf8');
        const current = parse(original);
        const changed = JSON.stringify(parse(candidate, current)) !== JSON.stringify(current);
        if (changed) await replace(path, candidate, revision(original));
        reply(200, revision(changed ? candidate : original));
      } finally {
        busy = false;
      }
    } catch (error) {
      reply(
        error.status || 400,
        error.code ? 'Could not access the selected file. Your draft is unchanged.' : error.message,
      );
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  return { server, url: origin + prefix, warnings: validate(doc) };
}
