# What the sign-in programs print and ask

Overdeck signs in with the provider's own program: Claude Code, Codex or Antigravity (`agy`). It runs the program
without a window where the program needs no answer in its terminal (PAN-8317), or only the code from the page, which
Overdeck hands to it (PAN-8447). This page says what each program does on
each system, and what proved it. `src/dashboard/server/services/setup-sign-in.ts` rests on it.

A cell names its proof:

- **probe** is `node scripts/sign-in-probe/probe.mjs`. It runs the real program in a terminal with a new, empty home
  and without an account. On macOS and Windows it runs only in `.github/workflows/sign-in-programs.yml`.
- **by hand** was seen by a person or an agent outside the probe, also with an empty home.
- **not proved** means that nobody saw it. Do not read it as "no".

Run the workflow again for a new version of a program, and when a sign-in starts to offer today's window without a
reason: then the program has probably changed a line.

## With a screen

The commands are `claude auth login --claudeai`, `codex login` and `agy login`.

### Linux

Claude Code 2.1.358, Codex 0.180.0 and agy 1.6.7, 2027-01-01. All cells are from the probe unless they say otherwise.

| | Claude Code | Codex | agy |
| --- | --- | --- | --- |
| Opens the page itself | yes | yes | yes |
| Printed address | `https://claude.ai/oauth/authorize`: **not** the opened one, and it ends in a code | `https://auth.openai.com/oauth/authorize`, the opened one | `https://accounts.google.com/o/oauth2/auth`, the opened one |
| Waits with | `Paste code here if prompted >`, always | nothing to answer | nothing to answer |
| Refused in the browser | exit 1 | exit 1 | exit 1 |
| Ctrl+C | exit 130 | ends by the signal | exit 1 |
| Its terminal is closed | ends | ends | **lives on** |
| No network | keeps waiting (by hand) | not proved | keeps waiting (by hand) |
| Good end | not proved | not proved | not proved |

### macOS

The same versions and the same date, arm64. All cells are from the probe.

| | Claude Code | Codex | agy |
| --- | --- | --- | --- |
| Opens the page itself | yes | yes: a browser started | yes |
| Printed address | the one of Linux, **not** the opened one | the one of Linux | the one of Linux, the opened one |
| Waits with | `Paste code here if prompted >`, always | nothing to answer | nothing to answer |
| Refused in the browser | exit 1 | exit 1 | exit 1 |
| Ctrl+C | exit 130 | ends by the signal | exit 1 |
| Its terminal is closed | ends | ends | **lives on** |
| No network | not proved | not proved | not proved |
| Good end | not proved | not proved | not proved |

### Windows

The same versions and the same date, x64. All cells are from the probe. The trial of the app runs
the sign-ins of Claude Code and Codex too ([WINDOWS.md](./WINDOWS.md)). There is no stand-in for the browser, so the probe sees that a browser started, but not at which address.

| | Claude Code | Codex | agy |
| --- | --- | --- | --- |
| Opens the page itself | yes | yes | yes |
| Printed address | the one of Linux | the one of Linux | the one of Linux |
| Waits with | `Paste code here if prompted >`, always | nothing to answer | nothing to answer |
| Refused in the browser | not proved: the probe does not know the opened address | exit 1 | exit 1 |
| Ctrl+C | exit 130 | ends (`0xC000013A`) | exit 1 |
| Its terminal is closed | ends | ends | ends |
| No network | not proved | not proved | not proved |
| Good end | not proved | not proved | not proved |

## Without a screen

The commands are `claude auth login --claudeai`, `codex login --device-auth` and `agy login --no-browser`. Linux, with
the versions and the date from above. Overdeck also takes this way on macOS, on Windows and on a computer with a screen
when the person sits at another computer, because a page that opens at the server does not reach them.

| | Claude Code | Codex | agy |
| --- | --- | --- | --- |
| Opens a page | no | no | no |
| Printed address | `https://claude.ai/oauth/authorize` | `https://auth.openai.com/codex/device` | `https://accounts.google.com/o/oauth2/auth` |
| Asks | the code from the page | nothing: it prints a one-time code, good for 15 minutes, for the page | the code from the page |
| Ctrl+C | exit 130 | ends by the signal | exit 1 |
| No network | not proved | exit 1 (by hand) | not proved |
| Good end | not proved | not proved | not proved |

## With a code

What Claude Code and agy do with the code that a person copies from the page, without a screen. The probe types two
made-up codes: a wrong one, and one without the part after its `#`. Codex wants no code.

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Claude Code: a wrong code | exit 1, [run][codes] | exit 1, [run][codes] | exit 1, [run][codes] |
| Claude Code: a code without its `#` part | says so and asks again, [run][codes] | says so and asks again, [run][codes] | says so and asks again, [run][codes] |
| Claude Code: a page opens, with a screen and `BROWSER=true` | no, [run][codes] | no, [run][codes] | no, [run][codes] |
| agy: a wrong code | exit 1, [run][codes] | exit 1, [run][codes] | exit 1, [run][codes] |
| agy: a code without `#` | exit 1, as for any wrong code, [run][codes] | exit 1, as for any wrong code, [run][codes] | exit 1, as for any wrong code, [run][codes] |
| Good end, for both | not proved | not proved | not proved |

[codes]: https://github.com/eltmon/overdeck/actions/runs/53204407718

The run is of 2027-01-01, with Claude Code 2.1.358 and agy 1.6.7. On macOS and Windows Claude Code opens its page also
without a screen, unless `BROWSER=true` is set. Overdeck sets it, so no page opens at the server.

On Linux both programs also took the same codes from a real tmux, pasted as Overdeck pastes them (by hand).

## The lines

The text of each program, the same on all three systems, without the query of an address. A line
outside this list makes Overdeck offer the window.

```text
claude auth login --claudeai
  Opening browser to sign in…
  If the browser didn't open, visit:
  https://claude.ai/oauth/authorize?…
  Paste code here if prompted >
  Couldn't log in: No authorization code received                  (refused)
  Finishing sign-in…                                               (after a code)
  Couldn't log in: That code wasn't accepted. It may be …          (a wrong code)
  That doesn't look like the full code. Copy all of it, …          (a code without its # part; it asks again)

codex login
  Starting local login server on http://localhost:1455.
  If your browser did not open, navigate to this URL to authenticate:
  https://auth.openai.com/oauth/authorize?…
  On a remote or headless machine? Use `codex login --device-auth` instead.
  OAuth callback error: Sign-in failed: access_denied              (refused)
  Error logging in: Sign-in failed: access_denied                  (refused)

codex login --device-auth
  Welcome to Codex [v0.180.0]
  OpenAI's command-line coding agent
  Follow these steps to sign in with ChatGPT using device code authorization:
  1. Open this link in your browser and sign in to your account
  https://auth.openai.com/codex/device
  2. Enter this one-time code (expires in 15 minutes)
  *****
  Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.

agy login
  Opening your browser to sign in with Google...
  If the browser doesn't open automatically, visit:
  https://accounts.google.com/o/oauth2/auth?…
  Waiting for sign-in to complete...
  Error: sign-in was denied in the browser (access_denied)         (refused)
  Error: login cancelled                                           (Ctrl+C)

agy login --no-browser
  Open this URL in a browser to sign in with Google:
  https://accounts.google.com/o/oauth2/auth?…
  Paste the authorization code (or full callback URL) and press enter:
  <the typed code, on a line of its own>
  E0101 … unified_oauth.go:278] unifiedOAuth: token exchange failed (a wrong code)
  Error: token exchange failed: oauth2: "invalid_grant" …          (a wrong code)
```

## What follows from it

- The address that Claude Code prints is for a code, so Overdeck shows it only together with the field for the code.
  With a screen, "Open the page again" starts the program again.
- No program asks a question of its own on any system before the browser answers, so none keeps its window there
  (`WINDOW_ONLY` in `setup-sign-in.ts` is empty).
- agy lives on without its terminal on Linux and macOS, so Overdeck ends a sign-in with Ctrl+C first and
  closes the terminal after that.
- Codex uses port 1455 for every sign-in: a second `codex login` ends the first one (by hand).
- Claude Code and agy have no way without a screen that needs no answer. There Overdeck shows the address and a field,
  and hands the code to the program. The window stays only for a question that Overdeck does not know.
- Claude Code asks for a code a second time, where agy ends. Overdeck treats both as a code that did not work, and the
  next try starts the program again, with a new address.
- A system on which a typed code does not reach a program goes into `WINDOW_WITHOUT_SCREEN` in `setup-sign-in.ts`. It
  keeps its window there.

## In a trial of the first day

A trial (PAN-8467) has its own home folder, so a sign-in that lies in a file there is its own. A sign-in in the keyring
belongs to the whole computer: a trial would show that of the person, and signing out there would sign the person out.

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Claude Code | a file of the trial | **the keyring** | a file of the trial |
| Codex | a file of the trial | a file of the trial | a file of the trial |
| agy | **the keyring** | **the keyring** | **the keyring** |
| `gh` | **the keyring** | **the keyring** | **the keyring** |

Where the table says the keyring, a trial never starts the sign-in or the sign-out of the program, and every reader of
the sign-in answers "signed out". The page says "You are signed in on this computer already. A trial cannot show this
step here.", or only the second sentence when nobody is signed in. `signInBelongsToComputer` in
`src/lib/trial/shared-things.ts` is the one place that knows the table.
