#!/usr/bin/env node
/**
 * UAT fixture for agent browser control (PAN-6042, WI-25). A `node:http` server on a free port
 * (or `--port <n>`) serving one page, `/`:
 *
 *   - a "Save" button (id `save`) that changes the document title to "Saved" when clicked
 *   - a password field (id `pw`) already filled with a secret the snapshot must mask
 *   - a link (id `api`) to the dashboard API port on 127.0.0.1, which the browser must block
 *
 * The API port is `--api-port <n>`, else `PORT`, else 3011. It prints its URL. With --check it
 * starts, requests /, prints the URL and the status, and exits 0.
 *
 *   node tests/fixtures/browser/pan-6042-uat-server.mjs [--host 0.0.0.0] [--port 4630] [--api-port 3013] [--check]
 */
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const check = args.includes('--check');
const host = option('--host', '127.0.0.1');
const port = Number(option('--port', '0'));
const apiPort = Number(option('--api-port', process.env.PORT ?? '3011'));

const HOME = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Agent fixture</title>
<style>
  body { font-family: sans-serif; margin: 24px; }
  button, input, a { display: block; margin: 16px 0; font-size: 16px; }
  button { width: 160px; height: 40px; }
</style>
</head>
<body>
<h1>Agent fixture</h1>
<button id="save" type="button" onclick="document.title = 'Saved'; this.textContent = 'Saved'">Save</button>
<label for="pw">Password</label>
<input id="pw" type="password" value="fixture-secret-6042" autocomplete="off">
<a id="api" href="http://127.0.0.1:${apiPort}/api/health">Open the dashboard API</a>
</body>
</html>`;

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (path !== '/') {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HOME);
});

server.listen(port, host, async () => {
  const address = server.address();
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${typeof address === 'object' && address ? address.port : port}/`;
  console.log(url);
  if (!check) return;
  const response = await fetch(url);
  console.log(`GET / → ${response.status}`);
  server.close();
  process.exit(response.status === 200 ? 0 : 1);
});
