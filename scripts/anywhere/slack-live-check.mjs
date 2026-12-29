#!/usr/bin/env node
// slack-live-check.mjs — local checks for the Slack app live check (PAN-6604 WI-1).
//
// Commands (each line of output is "ok   <step>" or "FAILED <step>: <detail>"; exit 0 on success,
// 1 on failure). No command retries a request.
//   health [--connect <url>] [--signing-secret-file <path>]
//       Checks the deployed connect Worker: /healthz reports slack true, /i/slack/install without a
//       state answers 400, and both webhooks refuse a bad signature. With the secret also: a signed
//       event that is 301 s old is refused as stale, and a signed url_verification returns its
//       challenge. Six requests; without the secret four, and the last two steps fail.
//   replay --signing-secret-file <path> --team <T…> --channel <C…> --ts <ts> --user <U…>
//          --bot-user <U…> [--connect <url>]
//       Sends one signed app_mention for a message that was already handled, as Slack's retry would,
//       with the text "<@bot> thanks". The proof of the dedupe is "duplicate" in the Worker log.
//   auth-test --token-file <path>
//       Asks Slack's auth.test whether a bot token works. Prints ok or Slack's error name.
//   scan [--marker <word>]… <file-or-dir>…
//       Fails when a file holds a token, a secret, a response URL or a marker word. Prints file, line
//       number and pattern, never the line.
//
// Secrets come only from files, never from arguments or the environment. The logic lives in
// slack-live-check-lib.mjs.
import { runCli } from './slack-live-check-lib.mjs';

process.exitCode = await runCli(process.argv.slice(2), { fetch, now: Date.now, print: console.log });
