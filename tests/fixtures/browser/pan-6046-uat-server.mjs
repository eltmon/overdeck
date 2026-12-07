#!/usr/bin/env node
// PAN-6046 (PRD WI-25, §9 Browser UAT): pages for saved passwords and passkeys. Usage:
//
//   node tests/fixtures/browser/pan-6046-uat-server.mjs
//
// Serves on 127.0.0.1 (a free port) and prints PAN6046_FIXTURE_URL=<base>:
//   /login    a username + password form that removes itself on submit (a login that worked)
//   /passkey  a button that calls navigator.credentials.get with no authenticator; the result
//             or error name lands in #result
// The fields and buttons are large and fixed so a click on the scaled browser-pane stream lands
// on them. Use made-up credentials only; never a real password.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const BOX = 'position:fixed;left:40px;width:400px;height:40px;font:20px sans-serif';

const LOGIN =
  '<!doctype html><meta charset="utf-8"><title>PAN-6046 login</title><body style="margin:0">' +
  '<form id="login" action="/session" method="post">' +
  `<input id="user" name="username" autocomplete="username" style="${BOX};top:40px">` +
  `<input id="pass" name="password" type="password" autocomplete="current-password" style="${BOX};top:100px">` +
  `<button id="submit" type="submit" style="${BOX};top:160px">Sign in</button>` +
  '</form><p id="done" style="position:fixed;top:240px;left:40px"></p>' +
  '<script>document.getElementById("login").addEventListener("submit",function(e){e.preventDefault();' +
  'this.remove();document.getElementById("done").textContent="Signed in";});</script>';

const PASSKEY =
  '<!doctype html><meta charset="utf-8"><title>PAN-6046 passkey</title><body style="margin:0">' +
  `<button id="ask" style="${BOX};top:40px">Sign in with a passkey</button>` +
  '<p id="result" style="position:fixed;top:120px;left:40px"></p>' +
  '<script>document.getElementById("ask").addEventListener("click",function(){' +
  'var out=document.getElementById("result");out.textContent="waiting";' +
  'navigator.credentials.get({publicKey:{challenge:new Uint8Array(32),timeout:120000,userVerification:"discouraged"}})' +
  '.then(function(){out.textContent="resolved";},function(e){out.textContent=e&&e.name?e.name:String(e);});});</script>';

/** Starts the fixture on 127.0.0.1; resolves with its base URL and a close function. */
export function startPan6046Fixture() {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const body = path === '/passkey' ? PASSKEY : LOGIN;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done(undefined));
          }),
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { base } = await startPan6046Fixture();
  console.log(`PAN6046_FIXTURE_URL=${base}/`);
}
