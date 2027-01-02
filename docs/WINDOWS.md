# Overdeck on Windows

What is proved on native Windows, by which run, and what is still missing.
WSL2 is not the subject: inside WSL2 Overdeck runs as on Linux.

## How Overdeck reaches Herdr

The job `terminal` in `.github/workflows/windows-terminal.yml` starts a real
Herdr 0.9.5 server on `windows-latest` and asks it ten questions through
Overdeck's own Herdr modules. The first seven answers below come from
[run 52795817773](https://github.com/eltmon/overdeck/actions/runs/52795817773) of
2026-12-30. No fallback of the plan was needed.
[Run 52798314722](https://github.com/eltmon/overdeck/actions/runs/52798314722)
gave the same answers with a server that `ensureHerdr` started. Questions 8 and 9
were added with #8132, and
[run 52828598749](https://github.com/eltmon/overdeck/actions/runs/52828598749)
answers the first nine. Question 10 came with #8321, and
[run 52987261006](https://github.com/eltmon/overdeck/actions/runs/52987261006)
answers all ten.

| # | Question | Answer | The way that works |
| --- | --- | --- | --- |
| 1 | Does Node connect to Herdr's pipe and get an answer to `ping`? | yes | The address is `\\.\pipe\` followed by the whole socket path, with backslashes: `\\.\pipe\C:\Users\<user>\AppData\Roaming\herdr\sessions\<session>\herdr.sock` |
| 2 | Does `default_shell` from a file in `HERDR_CONFIG_PATH` start Git Bash? | yes | `default_shell = "C:\\Program Files\\Git\\bin\\bash.exe"` under `[terminal]`. The pane has `MSYSTEM` set and finds `/usr/bin/bash`, although the server's own environment has neither |
| 3 | Does Herdr detect the stand-in as `claude` when a bash script starts it after `set -m`? | yes | The launch command stays `bash '<launcher>'`, and the launcher keeps `set -m`, as on Linux |
| 4 | Does `pane.read` return the `❯` of the stand-in? | yes | As it is, without `chcp.com 65001` |
| 5 | Does the server live on after the process that started it ends? | yes | Node's `spawn` with `detached: true` and `windowsHide: true`. The probe kills the starter, and the server still answers |
| 6 | Do `terminal session observe` and `control` print the frames that `herdr-stream.ts` reads? | yes | Unchanged: a snapshot first, and input typed 1 s after the attach came back 4 of 4 times. Input typed at once did not always: see below |
| 7 | Does closing the pane end the stand-in? | yes | `pane.close`, without `taskkill` |
| 8 | Does the argument `/review` reach the agent unchanged, and is every path of the launch a Windows path? | yes | The launcher sets `MSYS2_ARG_CONV_EXCL` for the start of the agent, so Git Bash does not turn `/review` into `C:/Program Files/Git/review` |
| 9 | Does a Git Bash below the agent convert paths as usual again? | yes | `--settings` sets `MSYS2_ARG_CONV_EXCL` to an empty value for the commands of the agent. With `*` it would stay off for them too |
| 10 | Does a Node host that Herdr does not detect count as running, answer over a pipe, and end with its child when the pane closes? | yes | The host listens on `\\.\pipe\` followed by its socket path. An open pane is the sign that it runs: see below |

The same run also showed:

- The file `herdr.sock` is only a marker. Node reports `ENOENT` for a pipe
  without a server, so `ENOENT` means that no server runs.
- Herdr removes the marker file when it stops in order. After a crash it can
  stay, so do not take the file as proof of a server. With a file left behind,
  `probeHerdrServer` answers `dead`, and `ensureHerdr` starts a new server.
- **Input can get lost while a pane is resized.** An attach with `control`
  resizes the pane. Input typed in that moment came back 3 of 4 times here, and
  not at all the one time it was tried in
  [run 52794766338](https://github.com/eltmon/overdeck/actions/runs/52794766338).
  That fits a resize that drops input, but the cause is not proved. Overdeck
  also resizes a new pane just before it types the launch command
  (`openAgentTab`). All six launches with the settings above (two in each of
  three runs) arrived. If a launch on Windows ever ends with "herdr detected no
  agent", look here first.
- A message that Overdeck submits reaches the stand-in, and `--resume`
  continues the same transcript.

## What Overdeck does with Herdr on Windows

- **Git Bash.** `findGitBash` (`src/lib/windows/git-bash.ts`) looks at
  `CLAUDE_CODE_GIT_BASH_PATH`, then at each `git.exe` on `PATH`, then in the two
  install folders. It accepts a folder by the same rule as Herdr, so it never
  returns the `bash.exe` of WSL. On a computer without Git, the app brings its
  own ([MANAGED-TOOLS.md](MANAGED-TOOLS.md)), and Herdr waits for it.
- **The config file.** Overdeck's server reads
  `<OVERDECK_HOME>\herdr\config.toml`, which Overdeck writes whole
  (`ensureOwnHerdrConfig`). The user's own Herdr file stays as it is, because it
  also decides the shell of the user's own sessions. `HERDR_CONFIG_PATH` of the
  user does not count for Overdeck's server.
- **The address.** `herdrSocketPath()` is the path of the marker file, and
  `herdrEndpoint(path)` is the pipe to connect to.
- **The host of an ACP agent and of Codex.** `dist/acp-host.js` and
  `dist/codex-app-server-host.js` each listen on the pipe called
  after its socket path (`hostEndpoint` in `src/lib/runtimes/host-transport.ts`)
  and leaves an empty marker file at that path. Overdeck looks at the file to
  see whether there is a host, and connects to the pipe.
- **Does the host still run?** On Windows Herdr names the program of a pane only
  when it knows it as a coding agent. For a Node host it names the shell, so
  "only the shell is left" does not mean that the host ended. Overdeck therefore
  starts such a host with `; exit` behind the launcher and marks the pane: the
  pane closes with the host, and an open pane means that the host runs
  (`paneProcessLiveness` in `src/lib/terminal-backends/herdr-pane-process.ts`).
- **Is there a server?** A pipe that does not exist means no. The process list
  is not asked, because the `ps` of Git lists only its own processes.

## Programs and PATH

- Only a `.exe` counts as a program (`src/lib/executable-search.ts`), because Node
  starts a `.cmd` only through a shell. A Claude Code installed with npm has
  only `claude.cmd` on `PATH`, so Overdeck takes the `claude.exe` of the package
  behind it (`npmProgramPaths`). Codex has its `codex.exe` in a second package for
  the processor, `@openai/codex-win32-x64` or `-arm64`, which npm puts inside or
  beside the first one; Overdeck looks at both places. It also finds the Codex of
  OpenAI's own installer, in `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`. The npm
  packages of Pi and OpenCode are not tried on Windows, so the app does not offer
  them there. Google's Antigravity (`agy.exe`) comes as one file from Google, and
  the app installs it.
- Overdeck updates no coding agent on Windows. A Codex of the user that is too old
  for the model ends the start with a message that names the needed version.
- A coding agent counts as installed when it starts with `--version`
  (`src/lib/program-starts.ts`), before a conversation and after an install. A
  file at its place proves nothing: npm first puts a text file of about 1 kB at
  `claude.exe`, and Windows has no exec bit. A program that gives no answer within
  20 s counts as installed, because Defender can slow a first start down.
- The launcher is a bash script, and bash splits `PATH` at the colon of `C:`
  too. `bashPathEntry` writes a folder as `/c/Users/...` in the three lines that
  extend `PATH`. Every other path in the launcher stays a Windows path.

## A conversation in the packed app

The job `installer` in `.github/workflows/windows-conversation.yml` builds
`Setup.exe`. The job `packed-app` installs it on a
computer without Git, Node.js, Herdr and Claude Code. Two of its three rows run the
trial below: as the
user of the runner, and as a new standard user named `Jörg Test`. The third row
is [the trial with Codex](#a-conversation-with-codex). Claude Code is
the real one, in the mode `auto` that a new user has. Only the API behind it is a
stand-in (`scripts/windows/stand-in-api.mjs`), because no job can sign in.
Microsoft Defender is on. If a runner refuses to turn it on, the job prints the
warning "Without Defender".

The script presses no button. It uses the routes behind the buttons, in this
order:

1. The app is installed, silently and for this user, and then updated with the
   same installer. The update removes a file that only the old install had. The
   updated app starts, and its health route answers. Its window opens on the first
   screen (PAN-8315).
2. A picture and a text file are uploaded, and a message with both is sent at
   once, without a project. Both names have a space and an umlaut. The
   conversation keeps the message and says what Overdeck installs (PAN-8169). It
   starts in `Overdeck\first message` in the user's folder, with a copy of the
   picture in `Pictures` and of the text file in `Files`, and no folder `Projects`
   is made (PAN-8318). The
   app gets Git, Node.js and Herdr by itself and names each with its size. The
   Claude Code hooks are registered with that Node.js, and `herdr.exe` does not
   carry the mark of a file from the internet.
3. Claude Code installs by itself too, because a message needs it. The app is
   still in its first start. No dialog may stand over the first screen, and a
   close request ends the app (PAN-8228, PAN-8315). The message came from outside
   the first screen, so Home shows everything from then on. At the next start the
   script closes the dialog "Overdeck on Windows" and then asks the window. Then it
   makes the app show the dialog once more and asks the window while the dialog is
   open and the window is disabled. Next it removes Claude
   Code and starts the app. When Claude Code installs again, the script ends npm
   and the app while npm's text file still stands at `claude.exe`. After one more
   start of the app, the conversation says that Claude Code installs, and it
   does. The script fails if three cuts come too late.
4. The conversation waits for the sign-in. The sign-in route opens a terminal
   that shows the address of Claude's login. Then the same login runs without a
   window: the route of the page says that it is open and asks nothing, no tool
   shows a window, and a stop leaves no `claude.exe` of it (PAN-8317). The script puts a gateway token into
   `~/.claude/settings.json` instead, and the kept message is answered once. The
   stand-in API got the exact bytes of the picture and the words of the text file,
   and the page can show the picture.
5. A second message with another picture is answered, and that picture arrives
   too. A command of the agent runs without a prompt, through the real hook. A
   question of the agent is pending in the dashboard, is answered there, and the
   agent gets the answer. A second question is read and answered through the agent
   route.
6. Stop ends the agent and keeps the picture. Resume continues the same transcript.
7. The view goes back to simple, and a wish for a small game starts a second
   conversation in `Overdeck\A small game with a spaceship` (PAN-8319). While the
   game is being made there is no result. Then the result has the title of the page.
   The browser of Overdeck shows the page. Here its download began at the second start
   of the app, because Home showed everything by then. The trial with Codex below shows
   the order of the first hour.
   Enter, sent through `/ws/browser`, starts the game. A change gives a new version
   in the same tab. Home then lists the game first, with a picture of it, and the
   route of the picture answers a JPEG (PAN-8320). The route behind **Open** answers 204, and a browser of
   Windows starts with the page. `Jörg Test` has no desktop, so there the
   request is only taken. The app closes and starts again: Home lists the same game
   with the same day and the same picture, and the game opens in a new tab.
8. No tool opened a window. The route behind **Show the files** lists the folder
   of the conversation, and its second route opens it. The user of the runner gets
   a window of Explorer at that folder, and the script closes it. `Jörg Test` has
   no desktop of its own and gets no window: there the request is only taken.
   CLIProxy is not on the disk, because no model needed
   it. The registry has no key of Git for Windows, and `PATH` is as before. No
   page and no log says that something is missing, no log names a path below
   `/proc`, and the dashboard knows the free memory.
9. The app ends. Herdr and the agent live on. The script closes every open
   dialog of the app and asks the window to close.

In step 3 and step 9 the app has 10 s to end after the close request. A later end
fails the trial, and no close step kills the app.

All steps passed for both users in
[run 52889027394](https://github.com/eltmon/overdeck/actions/runs/52889027394) of
2026-12-31. The install was cut off while `claude.exe` had 1078 bytes, and
`claude.exe --version` could not be started.

The closes of the first start passed for both users in
[run 52945303440](https://github.com/eltmon/overdeck/actions/runs/52945303440) of
2026-12-31. The app ended this long after the close request:

| Close request | runner | `Jörg Test` |
| --- | --- | --- |
| after the dialog of the first start | 0.4 s | 0.4 s |
| with that dialog open | 0.4 s | 0.3 s |
| at the end of the conversation | 0.4 s | 0.4 s |

The sign-in without a window passed for both users in
[run 53186627245](https://github.com/eltmon/overdeck/actions/runs/53186627245) of
2027-01-01.

The folder of the conversation, its two files and **Show the files** passed in
[run 53214271170](https://github.com/eltmon/overdeck/actions/runs/53214271170) of
2027-01-01. Explorer showed a window for the user of the runner and none for
`Jörg Test`.

The wish from the first screen, its game and the change passed for both users in
[run 53249260846](https://github.com/eltmon/overdeck/actions/runs/53249260846) of
2027-01-02 (PAN-8319). For the user of the runner **Open** started Edge with the page.
The route gives Explorer the `file:///` address, and Explorer gives Edge the plain path
of the file. For `Jörg Test` the request was only taken. Earlier runs found two faults:
the sync that the app runs by itself downloaded the browser in the first hour, and a
browser that was still being unpacked was started and failed.

The list of Home with the picture of the game, also after a restart of the app, passed for
both users in
[run 53270301913](https://github.com/eltmon/overdeck/actions/runs/53270301913) of
2027-01-02 (PAN-8320). The run before it failed for `Jörg Test`: a Chromium without the
marker of a finished install was on the disk, and setup took it for installed, so the browser
never came. Setup now asks for the marker and downloads again.

Before attachments were repaired (#8238), the upload of the first message failed
for both users with `500 {"error":"Invalid attachment path"}`, in
[run 52868979587](https://github.com/eltmon/overdeck/actions/runs/52868979587) of
2026-12-31.

Create and resume accept a folder only inside the home folder or a registered
project. On Windows that check ignores case and refuses another drive and a
network folder (`isWithin` in `src/lib/projects/path-containment.ts`). The checks
of attachments and of changed files use the same function.

## A conversation with Codex

The third row of `packed-app` holds a conversation with the real Codex in the
installed app (`scripts/windows/codex-conversation.mjs`), as a new standard user
named `Jörg Test` who has no Claude Code. Only OpenAI's API is a stand-in
(`scripts/windows/stand-in-openai.mjs`). Overdeck writes the `config.toml` of a
conversation new at each launch, so the workflow names the address of the stand-in
in `C:\ProgramData\OpenAI\Codex\config.toml`, which Codex reads too. The steps:

1. The app is installed and updated as above. It starts and gets Git, Node.js and
   Herdr by itself.
2. One install request brings `codex.exe`, and `codex --version` answers. No Claude
   Code comes with it.
3. Overdeck's own `pan sync` has run, and it left the browser of Overdeck out
   (PAN-8319). A message without a project is kept, and the conversation asks for the sign-in. It
   starts in the new folder `Overdeck\first message` (PAN-8318).
4. The sign-in route opens a pane that shows an address at `auth.openai.com`. The
   script closes the pane. Then the same login runs without a window, asks nothing,
   and a stop leaves no `codex.exe` of it (PAN-8317).
5. The script writes a made-up ChatGPT sign-in to `~/.codex/auth.json`. The kept
   message is answered once, and then a second message. ChatGPT becomes the default of
   new conversations.
6. A command writes a file into the folder of the conversation. Neither the user nor
   Codex's reviewer model is asked.
7. Codex asks a question, the dashboard shows it, and the answer given there
   arrives.
8. `notify` in the `config.toml` of the conversation names the hook file in the folder of
   this user, and Codex did not complain about the file. With a file that it cannot
   read, Codex 0.180.0 goes on with its own defaults and writes only one line about
   it, so Overdeck parses the file before it writes it (PAN-8476).
9. A newer sign-in in the copy of the conversation arrives in `~/.codex/auth.json`
   within 5 s.
10. Stop leaves no `codex.exe`. Resume continues the same thread with all earlier
   answers, and a third message is answered once.
11. Until now the browser of Overdeck is missing, and nothing downloads it. A first
    message from the first screen goes out and begins the download, and then the
    browser comes (PAN-8319).
12. No tool opened a window, CLIProxy is not on the disk, and the registry is as
    before.
13. The program that hosts Codex is taken away for one start. The card says that a part
    of Overdeck is missing, and after the repair **Try again** brings the answer. Each
    clean-up worked, and nothing asked for `ps`, which Windows does not have.
14. Herdr and Codex live on after the app ends.

[Run 53225430121](https://github.com/eltmon/overdeck/actions/runs/53225430121) of
2027-01-02 passed all of this with `codex.exe` 0.180.0. Earlier runs found two faults:
the packed app lacked the program that hosts Codex, and the sandbox refused the first
file in the user's whole profile.

**With a real account.** On 2027-01-01 the app built from commit `226d9f78604` ran on a
Windows 11 computer in daily use that was signed in to a real ChatGPT account (PAN-8476).
A conversation with `gpt-6.2-sol` started without a project and answered after 12 s. After
Stop and Resume it still knew the earlier exchange, and it ran a PowerShell command in the
sandbox. Nobody had to sign in again. Versions 0.103.0 and 0.104.1 as released cannot
start Codex on Windows.

Nothing proves yet that the sign-in from this window works with OpenAI, or that a real
model asks with this tool.

[Run 53214271170](https://github.com/eltmon/overdeck/actions/runs/53214271170) of
2027-01-01 passed the same steps with the conversation in
`Overdeck\first message`.

[Run 53249260846](https://github.com/eltmon/overdeck/actions/runs/53249260846) of
2027-01-02 passed all steps with the order of the download: nothing before the first
message from the first screen, and that message began it (PAN-8319).

What is different from macOS and Linux:

- **The sign-in is a copy.** A standard user may make no link to a file. So each
  conversation has a real `auth.json` in its own Codex folder, and its host compares
  that copy with `~/.codex/auth.json` every second (`src/lib/codex/auth-sync.ts`).
  The newest refresh wins, because OpenAI ends the older token. Codex reads its
  file again before it refreshes, so a copy that is one second old is enough. Two
  conversations that refresh within the same second can still sign each other out;
  signing in again repairs it. Links to folders are junctions, which need no rights.
- **The sandbox.** `config.toml` gets `[windows] sandbox = "unelevated"`. This mode
  needs no set-up and no administrator. Without it Codex has no sandbox on Windows,
  makes the folder read-only and asks before a command that writes.
- **A folder of its own.** Without a folder `Projects` in the user's profile, a
  conversation without a project starts in a folder of its own below `Overdeck`
  (PAN-8318, `src/lib/overdeck/start-folder.ts`). That counts for each coding agent,
  because the folder is chosen before the agent. The line under the title says
  "Files in" and the folder. A conversation in a project makes nothing.
- **The whole profile as the folder.** The sandbox refuses every write there, in
  subfolders too, and asks nobody. Somebody who registers the profile itself as a
  project gets no sandbox for that folder: Overdeck leaves the setting out, and Codex
  asks first. In the permission mode **Auto-review**, which is the default, Codex's
  reviewer model answers.
  [Run 53173960814](https://github.com/eltmon/overdeck/actions/runs/53173960814) of
  2027-01-01 measured this with `codex.exe` 0.180.0:

  | Folder | With the setting | Without it |
  | --- | --- | --- |
  | an ordinary folder | writes, nobody is asked | asks, then writes |
  | the whole profile | refused, nobody is asked | asks, then writes |
- **No native Codex terminal.** It needs a Unix socket that Node cannot open on
  Windows. The Terminal tab says so; messages, questions and commands work.
- **No CLIProxy.** Codex talks to OpenAI itself, so a conversation with Codex starts
  no CLIProxy on Windows.

## A conversation with Google's Antigravity

The workflow `.github/workflows/google-conversation.yml` runs the same trial on
Windows, macOS and Linux (`scripts/google-trial/trial.mjs`). It installs the
packed `@overdeck/core` with npm, not the desktop app, and starts its dashboard
with a new home folder. The program `agy` is the real one. Only Google's API is a
stand-in (`scripts/google-trial/stand-in-gemini.mjs`). Overdeck offers `agy` on
these three systems. The steps on Windows:

1. One install request brings `agy.exe`, and `agy --version` answers.
2. The first message is kept, and the conversation asks for the sign-in.
3. The sign-in route opens a Herdr pane that shows an address at
   `accounts.google.com`. Then the same login runs without a window, and a stop
   leaves no `agy` (PAN-8317). The container on Linux has no screen, so there the
   sign-in gives a link at `accounts.google.com` and a field for the code, and no
   window opens (PAN-8447). The trial types no code, because only a person may.
4. With an API key in place of an account, the kept message is answered once. A
   second message is answered, a command writes its file, and the answer to a
   question reaches `agy`.
5. Stop ends `agy`. Resume continues the same session with all earlier answers.
6. The environment of the user and of the computer in the registry is as before.

All steps passed in
[run 52990256142](https://github.com/eltmon/overdeck/actions/runs/52990256142) of
2026-12-31, 39 s after the start of the trial. The runner had Git and Node.js, its
Microsoft Defender was not turned on, and nobody signed in.

The sign-in without a window passed on Windows and macOS in
[run 53190097849](https://github.com/eltmon/overdeck/actions/runs/53190097849) of
2027-01-01. The Linux job of that run failed before its first step, because the
trial called `ps`, which its container lacks.

## How long the install takes

`packed-app` installs the app and then updates it with the same installer, and
prints one line for each with the seconds, the files and the MB of the app
folder. Microsoft Defender is on.

| | Before (PAN-8227) | After |
| --- | --- | --- |
| Files of the installed app | 21,097 | 13,119 |
| Size of the installed app | 1,259 MB | 811 MB |
| Fresh install | 224 to 519 s, median 336 s | 43 to 48 s, median 45 s |
| Update | not measured | 74 to 83 s, median 76 s |

Before: 18 installs of the nine runs from
[52837986504](https://github.com/eltmon/overdeck/actions/runs/52837986504) to
[52950303927](https://github.com/eltmon/overdeck/actions/runs/52950303927). After:
four installs and four updates of the runs
[52965742422](https://github.com/eltmon/overdeck/actions/runs/52965742422) and
[52968057706](https://github.com/eltmon/overdeck/actions/runs/52968057706), all of
2026-12-31.

Two changes make the difference. The installer unpacks straight into the app
folder ([BUILD.md](./BUILD.md#windows-installer)), and the package no longer holds
files that the app never reads
([DESKTOP-APP.md](./DESKTOP-APP.md#packaged-server-dependencies)).

The wait of 60 to 125 s before a fresh install unpacked anything is gone:
`app-64.7z` lay in the Temp folder after 5 s in all four.

An update unpacks after 36 to 47 s. Until then the uninstaller of the old version
runs, and it moves the old files to the Temp folder before it deletes them.

## `npx @overdeck/core`

This is the dashboard in your own browser, without the desktop app. On Windows
you see, in this order:

1. The terminal prints `Overdeck Dashboard` and `Starting server on port 3011
   (Node …)...`, then the log of the server. The log stays in that terminal as
   long as the dashboard runs.
2. When the dashboard answers, the terminal prints `http://localhost:3011` and
   your default browser opens it, signed in. If the dashboard has not answered
   after 60 s, the browser opens all the same.
3. The first page is Home.

[Run 53049963972](https://github.com/eltmon/overdeck/actions/runs/53049963972) of 2026-12-31
(`windows-smoke`, `windows-2022`) proves this in PowerShell, in Git Bash and with
`core.autocrlf=false`:

- Step 1c: `GET /` answers 200, and so does every file that the page names,
  its scripts and style sheet among them.
- Step 1d: a process of Microsoft Edge, the default browser of the runner, holds
  the address with the sign-in token.
- The pictures in the results show Home. A second, headless Edge takes them; no
  run sees the window that `pan serve` opened.

A run of `windows-smoke` is red when step 1c does not pass in one of the three.

Up to and including version 0.104.0 every page answered 404, and the browser
opened before the dashboard listened
([#4420](https://github.com/eltmon/overdeck/issues/4420)).

## What is missing

Conversations with Claude Code, Codex and Google Antigravity run. The notice that the app shows at its first
start says so, and it names the parts that are not there yet
(`apps/desktop/src/windows-notice.ts`): other coding agents, the sandbox for
agents, Docker stacks and tmux.

These parts have an issue:

| Issue | What is missing on Windows |
| --- | --- |
| [#8133](https://github.com/eltmon/overdeck/issues/8133) | A project with a Windows toolchain, from plan to merge |
| [#8134](https://github.com/eltmon/overdeck/issues/8134) | The Windows computer as a linked machine |
| [#8135](https://github.com/eltmon/overdeck/issues/8135) | Agents that make room for other programs |

No job signs in to a real account, so the way from the login page back to Claude
Code, Codex or Antigravity is not proved. Codex with an existing sign-in is tried by
hand, see above.

An agent for an issue that runs Codex still starts CLIProxy, and is not tried on
Windows. The plan usage of a ChatGPT account may stay empty there, because the
dashboard looks for `codex` on `PATH` only.

The log of the packed app also names code that still expects Unix. None of it
stops a conversation, and none of it is repaired yet:

- The dashboard cannot listen on `agent-api\dashboard.sock` and
  `sockets\github.sock` below `<OVERDECK_HOME>` (`EACCES`), because Node needs a
  named pipe on Windows. What that breaks for an agent's commands is not checked.
- The app finds its own files through `/dist/` in its path. Started from
  `apps/desktop/dist/win-unpacked`, it finds neither its CLI nor its database
  worker, so move that folder elsewhere before you start it.

## The stand-in for Claude Code

`scripts/windows/stand-in-claude.ts` is compiled to one `claude.exe` with
`bun build --compile`. It behaves like Claude Code as far as Overdeck looks:

- `--version` prints a Claude Code version; any other subcommand exits 0.
- `--session-id <id>` creates `%USERPROFILE%\.claude\projects\<folder>\<id>.jsonl`,
  and `--resume <id>` continues it.
- Each line it reads gets the answer `fake-reply:<text>`, on the screen and in
  the transcript.
- With `STAND_IN_LOG=<file>` it appends its pid and its arguments to that file.

Only the job `terminal` uses it. It proves the way to an agent, not Claude Code
itself. The job `packed-app` runs the real one.

## Run the checks on a branch

Four workflows cover Windows. Each starts only when a file of its path list
changed; the list stands in the workflow, with the step or question of each file.

| Workflow | Jobs | A pull request | A push to `main` | By hand |
| --- | --- | --- | --- | --- |
| `windows-conversation.yml` | `installer`, `packed-app` | yes | yes | yes |
| `windows-terminal.yml` | `terminal` | yes | no | yes |
| `google-conversation.yml` | `pack`, `conversation` (also macOS and Linux) | yes | no | yes |
| `windows-smoke.yml` | `pack`, `fixture`, `windows`, `wsl`, `summary` | yes | no | yes |

A push to a branch starts none of them, so a merge of `main` into a branch starts
nothing. To try a branch without a pull request, start a workflow by hand:

```bash
gh workflow run windows-conversation.yml --ref <branch>
gh workflow run windows-terminal.yml --ref <branch>
gh workflow run google-conversation.yml --ref <branch>
gh workflow run windows-smoke.yml --ref <branch>
```

A newer push to a pull request cancels its older run. A run on `main` goes on.
The installer takes about 20 minutes to build and about 45 s to install.

The installer does not wait for the approval of the review. The event
`pull_request_review` has no path filter, and a trial that appears only after the
approval either comes after the merge or holds it like a new required check.

`packed-app` prints one line for each step, with the seconds since its start. At
the first step that fails it prints `FAILED` with the reason, then the text of
every pane, the Herdr log and the log of the app and its dashboard. The artifacts
`packed-app-0` (the user of the runner), `packed-app-1` (`Jörg Test`) and
`packed-app-2` (`Jörg Test` with Codex) hold the
same files, the launcher and `windows.jsonl`, which lists each visible window.

`terminal` prints one line for each question, writes the table to the job summary, and
uploads the server log as `terminal-probe`. It is red when a question fails and
its fallback fails too. The first five questions have no fallback any more: the
probe starts the server with `ensureHerdr`, as `pan up` does, and the stand-in
with a launcher from `generateLauncherScript`, as a conversation does. So its
answers are those of Overdeck's own modules. It also checks that a marker file
left by a crash does not stop a new start.

The probe removes `MSYSTEM`, `SHELL` and Git's own tool folders from its
environment first. The desktop app has none of them, and a probe that hands them
on would prove too much.

The probe also runs on Linux and macOS, to work on the probe itself. There it
uses a throwaway home and its own Herdr session:

```bash
bun build --compile --outfile <folder>/claude scripts/windows/stand-in-claude.ts
node --import tsx scripts/windows/terminal-probe.mjs "$(command -v herdr)" <folder>/claude <output folder>
```
