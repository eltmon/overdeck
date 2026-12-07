// PAN-6043 WI-20: a local fixture for the P7 observe slow test (no external network).
//
// startObserveFixture() serves on 127.0.0.1:
//   /            a long page that logs a console error, fetches /api/data, writes localStorage,
//                and has a Copy button (navigator.clipboard.writeText), a Print button
//                (window.print()), a download link and a textarea to paste into
//   /api/data    JSON
//   /echo        the request headers as JSON
//   /auth        HTTP Basic sign-in: admin / pw (401 with WWW-Authenticate otherwise)
//   /file.txt    an attachment download
//   /motion      a page whose title says whether prefers-reduced-motion: reduce matches
import { createServer } from 'node:http';

const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

export const FIXTURE_CREDENTIALS = { username: 'admin', password: 'pw' };

export async function startObserveFixture() {
  const hits = [];
  const pages = {
    '/': () =>
      html(
        'Observe',
        `<h1>Observe fixture</h1>
<button id="copy" onclick="navigator.clipboard.writeText('copied by page')">Copy</button>
<button id="print" onclick="window.print()">Print</button>
<a id="download" href="/file.txt">Download</a>
<textarea id="paste"></textarea>
<div style="height: 6000px">tall</div>
<script>
  console.error('fixture console error');
  localStorage.setItem('theme', 'dark');
  window.fetchData = () => fetch('/api/data').then((r) => r.json()).then(() => 'ok', () => 'failed');
  fetchData();
</script>`,
      ),
    '/motion': () => html('motion', `<script>document.title = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference'</script>`),
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture');
    hits.push({ path: url.pathname, headers: request.headers });
    if (url.pathname === '/api/data') return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    if (url.pathname === '/echo') return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(request.headers));
    if (url.pathname === '/file.txt') {
      return void response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="file.txt"' }).end('fixture file');
    }
    if (url.pathname === '/auth') {
      const expected = `Basic ${Buffer.from(`${FIXTURE_CREDENTIALS.username}:${FIXTURE_CREDENTIALS.password}`).toString('base64')}`;
      if (request.headers.authorization !== expected) {
        return void response.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"', 'content-type': 'text/plain' }).end('sign in');
      }
      return void response.writeHead(200, { 'content-type': 'text/html' }).end(html('signed in', '<p>signed in</p>'));
    }
    const page = pages[url.pathname];
    if (!page) return void response.writeHead(404).end();
    response.writeHead(200, { 'content-type': 'text/html' }).end(page());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    hits,
    url: (path) => `http://127.0.0.1:${port}${path}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
