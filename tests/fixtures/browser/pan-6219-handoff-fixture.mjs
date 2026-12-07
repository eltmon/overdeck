#!/usr/bin/env node
// PAN-6219 (WI-9): a page for the dashboard hand-off UAT. Usage:
//
//   node tests/fixtures/browser/pan-6219-handoff-fixture.mjs <dashboardOrigin>
//
// Serves one page on 127.0.0.1 (a free port) with a same-tab link to the dashboard's Bots page
// (`#handoff`) and one to its Settings page (`#blocked`), then prints PAN6219_FIXTURE_URL=<url>.
// The links are large and fixed so a click on the scaled browser-pane stream lands on them.
import { createServer } from 'node:http';

const origin = process.argv[2];
if (!origin || !URL.canParse(origin)) {
  console.error('usage: pan-6219-handoff-fixture.mjs <dashboardOrigin>');
  process.exit(2);
}
const dashboard = new URL(origin).origin;

const BOX = 'position:fixed;left:40px;width:480px;height:120px;display:flex;align-items:center;justify-content:center;font:28px sans-serif;border:2px solid #333';
const page =
  '<!doctype html><meta charset="utf-8"><title>PAN-6219 hand-off fixture</title><body style="margin:0">' +
  `<a id="handoff" href="${dashboard}/bots?connect=hermes" style="${BOX};top:40px">Set up in Overdeck</a>` +
  `<a id="blocked" href="${dashboard}/settings" style="${BOX};top:220px">Dashboard settings</a>`;

const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
});
server.listen(0, '127.0.0.1', () => {
  console.log(`PAN6219_FIXTURE_URL=http://127.0.0.1:${server.address().port}/`);
});
