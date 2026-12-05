#!/usr/bin/env node
/**
 * UAT fixture for the browser pane (PAN-6038, WI-24, PRD AC-25). A `node:http` server on a free
 * port (or `--port <n>`) serving:
 *
 *   /       a button that changes its own text, a confirm('Delete order 1042?') button whose
 *           answer is written to the page, a <select> (All, Pending, Paid, Shipped, Refunded)
 *           whose value is written to the page, and a link to /admin
 *   /admin  401 with WWW-Authenticate: Basic realm="staging" until qa:secret is sent
 *
 * Every control sits at a fixed page position (CSS px), so a UAT driver can click it through the
 * stream: Mark as read at (24, 80, 200×40), Delete order 1042 at (24, 140, 200×40), the select at
 * (24, 200, 200×32), Admin area at (24, 260, 200×30). Results print beside each control.
 *
 * It prints its URL. With --check it starts, requests /admin without credentials, prints the URL
 * and the 401 status, and exits 0.
 *
 *   node tests/fixtures/browser/pan-6038-uat-server.mjs [--host 0.0.0.0] [--port 4610] [--check]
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
const EXPECTED = `Basic ${Buffer.from('qa:secret').toString('base64')}`;

const HOME = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Orders</title>
<style>
  body { font-family: sans-serif; margin: 0; }
  h1 { position: absolute; left: 24px; top: 8px; margin: 0; font-size: 28px; }
  #toggle, #delete, #status, #admin { position: absolute; left: 24px; width: 200px; box-sizing: border-box; font-size: 16px; }
  #toggle { top: 80px; height: 40px; }
  #delete { top: 140px; height: 40px; }
  #status { top: 200px; height: 32px; }
  #admin { top: 260px; height: 30px; display: block; line-height: 30px; }
  .result { position: absolute; left: 244px; font-size: 18px; }
</style>
</head>
<body>
<h1>Orders</h1>
<button id="toggle" type="button">Mark as read</button>
<button id="delete" type="button">Delete order 1042</button>
<span id="delete-result" class="result" style="top: 150px">No answer yet</span>
<select id="status" aria-label="Status">
  <option>All</option><option>Pending</option><option>Paid</option><option>Shipped</option><option>Refunded</option>
</select>
<span id="status-result" class="result" style="top: 204px">Showing All</span>
<a id="admin" href="/admin">Admin area</a>
<script>
  const toggle = document.getElementById('toggle');
  toggle.addEventListener('click', () => { toggle.textContent = toggle.textContent === 'Mark as read' ? 'Marked as read' : 'Mark as read'; });
  document.getElementById('delete').addEventListener('click', () => {
    document.getElementById('delete-result').textContent = confirm('Delete order 1042?') ? 'Deleted' : 'Kept';
  });
  const status = document.getElementById('status');
  status.addEventListener('change', () => { document.getElementById('status-result').textContent = 'Showing ' + status.value; });
</script>
</body>
</html>`;

const ADMIN = '<!doctype html><html><head><meta charset="utf-8"><title>Admin</title></head><body><h1>Admin area</h1><p>Signed in as qa.</p></body></html>';
const DENIED = '<!doctype html><html><head><meta charset="utf-8"><title>Sign-in required</title></head><body><h1>401</h1><p>Sign-in required.</p></body></html>';

const server = createServer((request, response) => {
  const path = (request.url ?? '/').split('?')[0];
  if (path === '/admin') {
    if (request.headers.authorization === EXPECTED) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(ADMIN);
    } else {
      response.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'www-authenticate': 'Basic realm="staging"' }).end(DENIED);
    }
    return;
  }
  if (path === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HOME);
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
});

server.listen(port, host, async () => {
  const address = server.address();
  const shownHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const url = `http://${shownHost}:${address.port}/`;
  console.log(url);
  if (!check) return;
  const response = await fetch(new URL('/admin', url));
  console.log(`GET /admin without credentials: ${response.status}`);
  server.close(() => process.exit(response.status === 401 ? 0 : 1));
});
