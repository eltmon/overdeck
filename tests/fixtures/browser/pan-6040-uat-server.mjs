#!/usr/bin/env node
/**
 * UAT fixture for Design Mode (PAN-6040, WI-26, PRD AC-27). A `node:http` server on a free port
 * (or `--port <n>`) serving:
 *
 *   /        an orders page: a toolbar with three buttons (Status, Scan barcode, Delete order) at
 *            (24, 64), a summary card at (24, 140, 320×120), a Checkout button at (24, 300, 200×44)
 *            whose element carries a fake React fiber chain naming CheckoutButton (inside Cart), and
 *            a link to /second at (24, 380)
 *   /second  a second page, for the navigation step (the palette stays, the selection clears)
 *
 * Every element sits at a fixed page position (CSS px), so a UAT driver can point at it through the
 * stream. It prints its URL. With --check it starts, requests /, prints the URL and the status, and
 * exits 0.
 *
 *   node tests/fixtures/browser/pan-6040-uat-server.mjs [--host 0.0.0.0] [--port 4620] [--check]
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
<title>Orders</title>
<style>
  body { font-family: sans-serif; margin: 0; background: #fff; }
  h1 { position: absolute; left: 24px; top: 8px; margin: 0; font-size: 28px; }
  #toolbar { position: absolute; left: 24px; top: 64px; display: flex; gap: 8px; }
  #toolbar button { width: 120px; height: 36px; font-size: 14px; }
  #summary { position: absolute; left: 24px; top: 140px; width: 320px; height: 120px; box-sizing: border-box;
    padding: 12px; border: 1px solid #ccc; border-radius: 8px; }
  #checkout { position: absolute; left: 24px; top: 300px; width: 200px; height: 44px; font-size: 16px;
    background: #0a7; color: #fff; border: 0; border-radius: 6px; }
  #second { position: absolute; left: 24px; top: 380px; font-size: 16px; }
</style>
</head>
<body>
<h1>Orders</h1>
<div id="toolbar" role="toolbar">
  <button id="status" class="toolbar-btn">Status</button>
  <button id="scan" class="toolbar-btn">Scan barcode</button>
  <button id="delete" class="toolbar-btn">Delete order</button>
</div>
<section id="summary" class="summary-card" aria-label="Order summary">
  <h2 style="margin:0;font-size:18px">Order 1042</h2>
  <p style="margin:8px 0 0">3 items · Total $42.00</p>
</section>
<button id="checkout" class="checkout-btn">Checkout</button>
<a id="second" href="/second">Second page</a>
<script>
  // A fake React fiber chain (Cart renders CheckoutButton), as a React development build would set.
  function Cart() {}
  function CheckoutButton() {}
  const cart = { type: Cart, return: null };
  const checkout = { type: CheckoutButton, return: cart, _debugSource: { fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5 } };
  document.getElementById('checkout')['__reactFiber$uat'] = { type: 'button', return: checkout };
  document.getElementById('checkout').addEventListener('click', () => { document.title = 'Checked out'; });
</script>
</body>
</html>`;

const SECOND = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Second</title></head>
<body style="font-family:sans-serif;margin:24px">
<h1 style="margin:0">Second page</h1>
<p id="note" style="position:absolute;left:24px;top:80px;margin:0">Design Mode stays on here; the selection is cleared.</p>
</body>
</html>`;

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  const body = path === '/' ? HOME : path === '/second' ? SECOND : null;
  if (!body) {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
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
