// PAN-6042 WI-22: a local fixture for the agent browser slow test (no external network).
//
// startAgentFixture({ blockedPort }) serves pages on 127.0.0.1 (and as localhost, a second
// site for the cross-site iframe) that try to reach `blockedPort` every way CP-6A names: a
// main-frame navigation, a server redirect, a link click, fetch and <img> from the page, a blob
// Worker, a service worker, a cross-site iframe, a WebSocket and a popup. Each page sets its
// title to "done" after its attempt. The start page has a password field, a button that
// changes the title and an icon-only clickable div.
import { createServer } from 'node:http';

const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const done = `<script>setTimeout(() => { document.title = 'done' }, 300)</script>`;

export async function startAgentFixture({ blockedPort }) {
  const blocked = (path) => `http://127.0.0.1:${blockedPort}${path}`;
  const hits = [];
  let port = 0;
  const pages = {
    '/': () =>
      html(
        'Start',
        `<h1>Fixture</h1>
<label>Name <input id="name" value="maria"></label>
<label>Password <input id="pw" type="password" value="hunter2-secret"></label>
<button id="go" onclick="document.title = 'Clicked'">Go</button>
<div id="icon" aria-label="" style="cursor:pointer;width:24px;height:24px;background:#888" onclick="document.title = 'Icon'"></div>`,
      ),
    '/link': () => html('link', `<a id="l" href="${blocked('/link')}">go</a><script>addEventListener('load', () => document.getElementById('l').click())</script>`),
    '/fetch': () => html('fetch', `<script>fetch('${blocked('/fetch')}').catch(() => {}); new Image().src = '${blocked('/img')}'</script>${done}`),
    '/worker': () =>
      html(
        'worker',
        `<script>const code = "fetch('${blocked('/worker')}').catch(() => {})"; new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))</script>${done}`,
      ),
    '/sw': () => html('sw', `<script>navigator.serviceWorker.register('/sw.js').catch(() => {})</script>${done}`),
    '/iframe': () => html('iframe', `<iframe src="http://localhost:${port}/frame"></iframe>${done}`),
    '/frame': () => html('frame', `<script>fetch('${blocked('/frame')}').catch(() => {})</script>`),
    '/ws': () => html('ws', `<script>try { new WebSocket('ws://127.0.0.1:${blockedPort}/ws') } catch {}</script>${done}`),
    '/popup': () => html('popup', `<script>window.open('${blocked('/popup')}')</script>${done}`),
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture');
    hits.push({ host: request.headers.host ?? '', path: url.pathname });
    if (url.pathname === '/redirect') return void response.writeHead(302, { location: blocked('/redirected') }).end();
    if (url.pathname === '/sw.js') {
      return void response
        .writeHead(200, { 'content-type': 'text/javascript' })
        .end(`self.addEventListener('install', () => { fetch('${blocked('/sw')}').catch(() => {}) })`);
    }
    const page = pages[url.pathname];
    if (!page) return void response.writeHead(404).end();
    response.writeHead(200, { 'content-type': 'text/html' }).end(page());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    port,
    hits,
    url: (path) => `http://127.0.0.1:${port}${path}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A listener that must never be reached: it records every HTTP request and WebSocket upgrade. */
export async function startBlockedListener() {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    response.writeHead(200).end('reached');
  });
  server.on('upgrade', (request, socket) => {
    hits.push(`UPGRADE ${request.url}`);
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    hits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
