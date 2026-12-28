#!/usr/bin/env node
// PAN-7797 (PRD WI-6): a local site with the sign-ins a person meets. Usage:
//
//   node tests/fixtures/browser/pan-7797-sign-in-site.mjs
//
// Serves on 127.0.0.1 (a free port) and prints PAN7797_FIXTURE_URL=<base>. Every way ends at /apps:
//   /login?way=mail    user and password, then a code that came by mail; the code then goes through the
//                      address, the title and the console of /finish, as on real sites
//   /login?way=pages   the user on the first page, the password on a second one
//   /login?way=window  a button that opens a sign-in window; the first page moves on while it is open
// Fields and buttons have fixed places, so a click on the scaled stream lands on them: the first field at
// y 60, the second at y 120, the button at y 180. Use made-up credentials only.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const BOX = 'position:fixed;left:40px;width:400px;height:40px;font:20px sans-serif';
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="margin:0">${body}`;
const form = (action, fields) =>
  `<form action="${action}" method="post">` +
  fields.map((field, index) => `<input ${field} style="${BOX};top:${40 + index * 60}px">`).join('') +
  `<button type="submit" style="${BOX};top:160px">Continue</button></form>`;
const button = (id, label, script) =>
  `<button id="${id}" style="${BOX};top:160px">${label}</button><script>document.getElementById("${id}").addEventListener("click",function(){${script}});</script>`;

const USER = 'name="user" autocomplete="username"';
const PASSWORD = 'name="password" type="password" autocomplete="off"';

const PAGES = {
  '/login?way=mail': page('Sign in', form('/login?way=mail', [USER, PASSWORD])),
  '/code': page('Enter the code', `<p>We sent you a code by mail.</p>${form('/code', ['name="code" autocomplete="one-time-code"'])}`),
  '/login?way=pages': page('Sign in', form('/login?way=pages', [USER])),
  '/login/password': page('Password', form('/login/password', [PASSWORD])),
  '/login?way=window': page('Sign in', button('open', 'Sign in with Example', 'window.open("/idp/start","_blank","width=500,height=600");')),
  // The first click signs in and moves the first page on; the second one closes the window.
  '/idp/start': page('Example', button('allow', 'Allow', 'if(window.done)window.close();window.done=true;window.opener.location="/apps";this.textContent="Close";')),
  '/apps': page('Your apps', '<p>You are signed in.</p>'),
};
const NEXT = { '/login?way=mail': '/code', '/login?way=pages': '/login/password', '/login/password': '/apps' };

const formBody = async (request) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  return new URLSearchParams(text);
};

/** Starts the site on 127.0.0.1; resolves with its base URL and a close function. */
export function startPan7797SignInSite() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const key = `${url.pathname}${url.pathname === '/login' ? url.search : ''}`;
    if (request.method === 'POST') {
      const body = await formBody(request);
      const location = key === '/code' ? `/finish?code=${encodeURIComponent(body.get('code') ?? '')}` : NEXT[key];
      response.writeHead(303, { location }).end();
      return;
    }
    const html = key === '/finish'
      ? page('Signing in', '<script>var code=new URLSearchParams(location.search).get("code");document.title="Code "+code;' +
          'console.log("code "+code);fetch("/apps?code="+code).then(function(){location.replace("/apps");});</script>')
      : PAGES[key];
    response.writeHead(html ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(html ?? 'Not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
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
  const { base } = await startPan7797SignInSite();
  console.log(`PAN7797_FIXTURE_URL=${base}/login?way=mail`);
}
