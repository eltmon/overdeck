#!/usr/bin/env node
/**
 * UAT fixture for agent observe and environment (PAN-6043, WI-23). A `node:http` server on a free
 * port (or `--port <n>`) serving:
 *
 *   /          a page that logs a console error ("uat console error"), with a Print button
 *              (id `print`, calls window.print()) and a Download link (id `download`)
 *   /report.txt an attachment download
 *
 * It prints its URL. With --check it starts, requests /, prints the URL and the status, and exits 0.
 *
 *   node tests/fixtures/browser/pan-6043-uat-server.mjs [--host 0.0.0.0] [--port 4631] [--check]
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

const HOME = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Observe UAT</title>
<style>
  body { font-family: sans-serif; margin: 24px; }
  button, a { display: block; margin: 16px 0; font-size: 16px; }
  button { width: 160px; height: 40px; }
</style>
</head>
<body>
<h1>Observe UAT</h1>
<button id="print" type="button" onclick="window.print()">Print</button>
<a id="download" href="/report.txt">Download the report</a>
<script>console.error('uat console error')</script>
</body>
</html>`;

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (path === '/report.txt') {
    response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' }).end('uat report\n');
    return;
  }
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
