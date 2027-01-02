# Managed tools

Overdeck gets the command-line tools it needs by itself, without sudo, Homebrew or a terminal
([PAN-8103](https://github.com/eltmon/overdeck/issues/8103)). This page says where they live, when they
are installed, how to raise a version, and how to publish a new Git for Linux.

A normal Linux with glibc, macOS and Windows need nothing installed before the desktop app.
`npx @overdeck/core` runs on Node.js, so that way needs Node.js 22.16 or later first. On Windows Overdeck
gets Node.js, Git, Herdr, GitHub CLI, CLIProxyAPI, Antigravity and Ollama, and needs no administrator rights for it
([PAN-8131](https://github.com/eltmon/overdeck/issues/8131), see "On Windows" below).

## Where they live

| Path | Content |
| --- | --- |
| `<OVERDECK_HOME>/tools/<tool>/<version>/` | What was unpacked. A folder with the name of a version is always complete: the download is checked and unpacked beside it, then renamed. |
| `<OVERDECK_HOME>/tools/bin/` | Links to the tools. This folder is first on PATH for the dashboard, the CLI and every local agent launcher (`src/lib/managed-tools/path.ts`). |
| `<OVERDECK_HOME>/tools/transformers/<version>/` | The npm package for local embeddings, fetched at the first embedding (`src/lib/docs/transformers-package.ts`, [DOCS-RAG.md](DOCS-RAG.md#the-embedding-package)). |
| `~/.local/bin/herdr` | Herdr on Linux and macOS, where its own installer puts it, so `herdr update` keeps working (`src/lib/herdr-setup/binary.ts`). |
| `~/.local` | Coding agents the user picks, from npm (`src/lib/coding-agent-install.ts`). |
| `~/.local/bin/agy` | Antigravity, Google's program for a Google account, on Windows `agy.exe` (`src/lib/antigravity-install.ts`). It updates itself there. |

`tools/bin` holds a tool only when the computer has none that is good enough. Each start of the dashboard
checks again, and points a tool in the folder at the user's own one when the user installed a good one in the
meantime. Nothing adds the folder to the user's own shell. In an agent the folder comes after the agent's
`git-guard` folder, so the `git` and `gh` guards stay in front.

## When a tool is installed

`ensureManagedTool` (`src/lib/managed-tools/install.ts`) first looks for the user's own tool:

1. One on the dashboard's PATH that is good enough is used as it is.
2. One that only the login shell finds, for example from nvm or Homebrew, gets a link in `tools/bin`.
3. Else the pinned file is downloaded and checked.

Good enough means Node.js 22.16.0 or later with `npm` beside it, Git 2.38.0 or later, Ollama 0.14.0 or later,
and any version of the others that answers. On macOS, `/usr/bin/git` without the Command Line Tools only opens Apple's
installer window, so Overdeck never runs it in that state.

Install jobs run in the dashboard server (`src/lib/setup-installer.ts`):

- **At the first start:** Node.js, Git and tmux (not on Windows) as one job, then Herdr when it is the terminal backend.
  This runs only in the default home, as a user other than root, outside `CI`, Vitest and peer dashboards
  (`automaticInstallAllowed`).
- **With a button on Home:** GitHub CLI, Claude Code, Codex, Antigravity and, except on Windows, socat
  ([MANAGED-SOCAT.md](MANAGED-SOCAT.md)), Pi and OpenCode, and a new try of everything above.
- **By sending a message:** a message to an agent that is missing starts the install of that agent, when it is Claude
  Code, Codex or Antigravity, or, except on Windows, Pi or OpenCode. The message is kept, and the conversation starts by itself afterwards. Where
  `automaticInstallAllowed` is false, and on a metered connection, the conversation shows the Install button instead
  ([DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md#messages-kept-until-a-conversation-can-start-pan-8169)).
- **With the feature that needs it:** GitLab CLI, mkcert, ttyd and CLIProxyAPI.
- **After a yes:** Ollama ([PAN-8471](https://github.com/eltmon/overdeck/issues/8471)). `pan install` asks for it on a
  terminal, and Settings → Providers → Ollama has a button. No start of the dashboard, no `pan sync` and no embedding
  downloads it, because the file for Linux and Windows has 1.8 GB. It needs no password.

Without a network the job waits and tries again after 15 s, 30 s, 60 s and then every 5 minutes. On a
metered connection an automatic install waits, and a button starts it at once.

Each try looks for the user's own tools once: finding out what is missing and installing it share the
answers. The next try looks again, because the user may have installed a tool while the job waited
(PAN-8521).

## On Windows

Windows needs administrator rights for a link to a file. So `tools\bin\<tool>` is a junction, a link to a
folder that every user may make, and one folder for each tool goes on PATH:

| Folder on PATH | Leads to |
| --- | --- |
| `tools\bin\git\cmd` | `tools\bin\git` is the root of Git for Windows, so its Git Bash is `tools\bin\git\bin\bash.exe` |
| `tools\bin\node` | `node.exe`, `npm.cmd`, `npx.cmd` |
| `tools\bin\herdr` | `herdr.exe` and the files that it needs beside it |
| `tools\bin\gh` | `gh.exe` |
| `tools\bin\ollama` | `ollama.exe` and its `lib` folder |

- **Good enough** means the same versions as above, with two additions. Git must have its Git Bash, because the
  agents run in it: MinGit does not count. Node.js needs `npm.cmd` beside it. No login shell is asked.
- **Git is PortableGit**, a program that unpacks itself. It writes no registry key and no PATH. Overdeck
  adds a `SOURCE.txt` to its folder, which says where the source is, as the license asks.
- **Herdr waits for Git**, because its server starts panes with Git Bash. A Herdr that Overdeck got is
  replaced through the pin, never with `herdr update`.
- **CLIProxyAPI arrives with the first model that needs it.** A start of the dashboard, `pan up` and
  `pan restart` leave a missing one alone. The launch of a model that uses the ChatGPT sign-in downloads and
  starts it, and launches at the same time share one download (`ensureCliproxyForModel` in
  `src/lib/cliproxy.ts`). From then on it is supervised as on Linux and macOS.
- **Programs that run** cannot be overwritten on Windows, only renamed. A new CLIProxyAPI moves the old one to
  `bin\cliproxy-old-<random>.exe`, and the next install deletes that file.
- **Ollama** was not tried on a real Windows computer yet.
- **Windows on ARM** has no rows of its own.

[WINDOWS.md](WINDOWS.md) says which run proves this.

## The table

`src/lib/managed-tools/pins.ts` is the source. This table repeats it.

| Tool | Version | License | Platform | Bytes | sha256 | Source |
| --- | --- | --- | --- | ---: | --- | --- |
| Node.js | 24.24.0 | MIT | linux-x64 | 58,536,341 | `dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937` | [file](https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz) |
| Node.js | 24.24.0 | MIT | linux-arm64 | 58,151,492 | `b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8` | [file](https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.gz) |
| Node.js | 24.24.0 | MIT | darwin-x64 | 54,598,457 | `584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272` | [file](https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-x64.tar.gz) |
| Node.js | 24.24.0 | MIT | darwin-arm64 | 53,188,409 | `a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14` | [file](https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz) |
| Node.js | 24.24.0 | MIT | win32-x64 | 37,858,374 | `97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc` | [file](https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip) |
| Git | 2.56.1 | GPL-2.0 | linux-x64 | 17,215,001 | `8cd7307ebe7e259ff7bd6b233e5a155b9fe4be4f9650d8ac6c474ffd3731f431` | [file](https://github.com/eltmon/overdeck/releases/download/git-static-v2.56.1-1/git-static-linux-x86_64.tar.gz) |
| Git | 2.56.1 | GPL-2.0 | linux-arm64 | 16,779,460 | `77b72dd87ec7fa46da97de08956ef8e49ea5b06d821cf73de29949d38edd8c03` | [file](https://github.com/eltmon/overdeck/releases/download/git-static-v2.56.1-1/git-static-linux-aarch64.tar.gz) |
| Git | 2.56.1 | GPL-2.0 | darwin-x64 | 67,474,483 | `4522e2bdcc52c8f205f5fe561d337a24fa0a16d190ac47eb85fcc09a5fdb9da4` | [file](https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-x64.tar.gz) |
| Git | 2.56.1 | GPL-2.0 | darwin-arm64 | 63,505,301 | `50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a` | [file](https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-arm64.tar.gz) |
| Git | 2.56.1 | GPL-2.0 | win32-x64 | 69,576,064 | `61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391` | [file](https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe) |
| tmux | 3.8a | ISC | linux-x64 | 1,156,604 | `246a351ab97115f5ed73b76e34cf483e7fdfbee36ba0b1d2ccac6b3210b59c20` | [file](https://github.com/tmux/tmux-builds/releases/download/v3.8a/tmux-3.8a-linux-x86_64.tar.gz) |
| tmux | 3.8a | ISC | linux-arm64 | 1,153,154 | `8ded7724c932105d36caa6a3ba841f9dd4f31ae825c4c5e1edce8fd9a30ecca2` | [file](https://github.com/tmux/tmux-builds/releases/download/v3.8a/tmux-3.8a-linux-arm64.tar.gz) |
| tmux | 3.8a | ISC | darwin-x64 | 762,723 | `d672f75b75151c27554ba0bd2ed18077db3d4117546381ec38ae5e669b2a2aba` | [file](https://github.com/tmux/tmux-builds/releases/download/v3.8a/tmux-3.8a-macos-x86_64.tar.gz) |
| tmux | 3.8a | ISC | darwin-arm64 | 727,056 | `548ea629c0439c44d8fdae413af509aa26e1ede9fc579fd9bdd731ef7d918aa9` | [file](https://github.com/tmux/tmux-builds/releases/download/v3.8a/tmux-3.8a-macos-arm64.tar.gz) |
| Herdr | 0.9.5 | Apache-2.0 | linux-x64 | 30,285,672 | `14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d` | [file](https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-x86_64) |
| Herdr | 0.9.5 | Apache-2.0 | linux-arm64 | 27,900,752 | `17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c` | [file](https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-aarch64) |
| Herdr | 0.9.5 | Apache-2.0 | darwin-x64 | 24,367,600 | `5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369` | [file](https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-macos-x86_64) |
| Herdr | 0.9.5 | Apache-2.0 | darwin-arm64 | 22,536,176 | `fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2` | [file](https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-macos-aarch64) |
| Herdr | 0.9.5 | Apache-2.0 | win32-x64 | 10,037,141 | `d2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf` | [file](https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-windows-x86_64.zip) |
| GitHub CLI | 2.108.0 | MIT | linux-x64 | 15,257,291 | `09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e` | [file](https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz) |
| GitHub CLI | 2.108.0 | MIT | linux-arm64 | 13,866,349 | `46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02` | [file](https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_arm64.tar.gz) |
| GitHub CLI | 2.108.0 | MIT | darwin-x64 | 15,944,025 | `6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4` | [file](https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_amd64.zip) |
| GitHub CLI | 2.108.0 | MIT | darwin-arm64 | 14,320,655 | `1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509` | [file](https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_arm64.zip) |
| GitHub CLI | 2.108.0 | MIT | win32-x64 | 15,420,133 | `fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7` | [file](https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_amd64.zip) |
| GitLab CLI | 1.141.0 | MIT | linux-x64 | 21,869,349 | `0147da1669cc0833533cc31d444294a9cac14577637eb181a327383c7a063893` | [file](https://gitlab.com/gitlab-org/cli/-/releases/v1.141.0/downloads/glab_1.141.0_linux_amd64.tar.gz) |
| GitLab CLI | 1.141.0 | MIT | linux-arm64 | 19,997,855 | `0ecd71faac5a744fbf0abd35224d2bda3a008f6211effd7190020c1f461d0e5e` | [file](https://gitlab.com/gitlab-org/cli/-/releases/v1.141.0/downloads/glab_1.141.0_linux_arm64.tar.gz) |
| GitLab CLI | 1.141.0 | MIT | darwin-x64 | 22,674,076 | `d8b08fddac6a0e5b64af8a850fdc48bf02c770eb5ab2a1bbaea35e4b55735fb4` | [file](https://gitlab.com/gitlab-org/cli/-/releases/v1.141.0/downloads/glab_1.141.0_darwin_amd64.tar.gz) |
| GitLab CLI | 1.141.0 | MIT | darwin-arm64 | 20,764,154 | `e2329708f9879a893ade8c74f77c5ad016f3699d8a10832d6d2cfe368c276a01` | [file](https://gitlab.com/gitlab-org/cli/-/releases/v1.141.0/downloads/glab_1.141.0_darwin_arm64.tar.gz) |
| mkcert | 1.4.4 | BSD-3-Clause | linux-x64 | 4,788,866 | `6d31c65b03972c6dc4a14ab429f2928300518b26503f58723e532d1b0a3bbb52` | [file](https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-linux-amd64) |
| mkcert | 1.4.4 | BSD-3-Clause | linux-arm64 | 4,633,188 | `b98f2cc69fd9147fe4d405d859c57504571adec0d3611c3eefd04107c7ac00d0` | [file](https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-linux-arm64) |
| mkcert | 1.4.4 | BSD-3-Clause | darwin-x64 | 5,303,728 | `a32dfab51f1845d51e810db8e47dcf0e6b51ae3422426514bf5a2b8302e97d4e` | [file](https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-darwin-amd64) |
| mkcert | 1.4.4 | BSD-3-Clause | darwin-arm64 | 5,174,450 | `c8af0df44bce04359794dad8ea28d750437411d632748049d08644ffb66a60c6` | [file](https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-darwin-arm64) |
| ttyd | 1.7.7 | MIT | linux-x64 | 1,362,040 | `8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55` | [file](https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.x86_64) |
| ttyd | 1.7.7 | MIT | linux-arm64 | 1,370,112 | `b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165` | [file](https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.aarch64) |
| CLIProxyAPI | 8.0.71 | MIT | linux-x64 | 25,889,146 | `4f97e0b0ca8c1cb9f143d08e7e9708e89b8275b311274ec05f10d78bd3f126b7` | [file](https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.71/CLIProxyAPI_8.0.71_linux_amd64.tar.gz) |
| CLIProxyAPI | 8.0.71 | MIT | linux-arm64 | 23,309,960 | `71e796e0dad314523d07709e4aee970e471bb64ad352c9377c617652fb76f3ce` | [file](https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.71/CLIProxyAPI_8.0.71_linux_aarch64.tar.gz) |
| CLIProxyAPI | 8.0.71 | MIT | darwin-x64 | 25,841,121 | `0f225d9c93e7790bcfac434f49fa9bd091c53c699ff6e373bb41d7192cc04c2a` | [file](https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.71/CLIProxyAPI_8.0.71_darwin_amd64.tar.gz) |
| CLIProxyAPI | 8.0.71 | MIT | darwin-arm64 | 23,836,464 | `7e6bb4a0342c96f309cd740471d5d91632b3c92144fa71d7e95a76dd3b4e6f5a` | [file](https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.71/CLIProxyAPI_8.0.71_darwin_aarch64.tar.gz) |
| CLIProxyAPI | 8.0.71 | MIT | win32-x64 | 26,161,733 | `2abb04e065b2c399b3610a6bc19e155589dd704d6d8ea63c129917d8ebd08ca9` | [file](https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.71/CLIProxyAPI_8.0.71_windows_amd64.zip) |
| Antigravity | 1.6.7 | Google Terms of Service | linux-x64 | 134,345,772 | `5b977614001ccb9463753b89073c78ad2a38cb1f28f411512f9f1764e8d7f597` | [file](https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.7/agy_cli_linux_x64.tar.gz) |
| Antigravity | 1.6.7 | Google Terms of Service | linux-arm64 | 123,202,706 | `64e6b4a11b351e6b9a7bdd17763671cc0ed1bb49a439c2d0395d6057981b1200` | [file](https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.7/agy_cli_linux_arm64.tar.gz) |
| Antigravity | 1.6.7 | Google Terms of Service | darwin-x64 | 123,151,297 | `b3849ce9db530a0191da8c5ff6c4a4c58e2a31bb1fe3631dba3af107ac4c8dd5` | [file](https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.7/agy_cli_mac_x64.tar.gz) |
| Antigravity | 1.6.7 | Google Terms of Service | darwin-arm64 | 114,588,436 | `b73ec87ea168deea833c903494dfb0db6b5cbf8c0611f9525ccaabd604d801b8` | [file](https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.7/agy_cli_mac_arm64.tar.gz) |
| Antigravity | 1.6.7 | Google Terms of Service | win32-x64 | 114,195,538 | `e2b0df191173af0652a2afe3e7007a5c191b1099f50161a0f724c10c0f40663c` | [file](https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.7/agy_cli_windows_x64.zip) |
| Ollama | 0.40.26 | MIT | linux-x64 | 1,757,318,934 | `af4d3fd9162092b20626fcf1c28903d45fffe4b32a58a10343121467122a802d` | [file](https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-linux-amd64.tar.zst) |
| Ollama | 0.40.26 | MIT | linux-arm64 | 1,822,722,683 | `9be76f2e6c315b9d60b4a4bdcf6620e91bb742ab238f0daffb71a4c8e110aaaa` | [file](https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-linux-arm64.tar.zst) |
| Ollama | 0.40.26 | MIT | darwin-x64 | 199,141,603 | `9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c` | [file](https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-darwin.tgz) |
| Ollama | 0.40.26 | MIT | darwin-arm64 | 199,141,603 | `9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c` | [file](https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-darwin.tgz) |
| Ollama | 0.40.26 | MIT | win32-x64 | 1,812,044,673 | `29af00634c3e9122d0c48bc4973b96b5a1fd62ce359b0a25043c36c522bfc891` | [file](https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-windows-amd64.zip) |

## How the bytes are checked

`fetchPinned` (`src/lib/managed-tools/download.ts`) stops a download that is larger than its row says, and
refuses one whose size or sha256 differs. Nothing is unpacked or run before that. The hashes are in the
code, so a changed file on the server cannot reach a user without a pull request here.

The coding agents from npm have no row: npm checks the integrity of the packages it downloads. Antigravity has
rows, because it comes as a release file from Google. Overdeck starts the checked file once before it puts it in
place, and never runs Google's install script. An agy that is already on the computer and starts is left alone.

## Raise a version

1. Change the version in `pins.ts`. Take the sha256 from the publisher's own checksum file when there is one,
   download every file, and compare the size and the hash.
2. Change the rows of the table above.
3. Run `npx vitest run tests/unit/lib/managed-tools/pins.test.ts tests/unit/lib/managed-tools/install.test.ts`.

A computer that has the old Node.js, Git or tmux gets the new one at the next dashboard start. The old
folder stays. On Linux and macOS the Herdr pin is only for a first install; later updates are `herdr update`.
On Windows the pin is the only way to a new Herdr.

The Antigravity pin is only for a first install too: agy replaces its own file when it updates itself. Take a new
row from the `digest` of each `agy_cli_*` asset in `gh api repos/google-antigravity/antigravity-cli/releases/latest`.
The pull request then runs `google-conversation.yml`, which installs that build on Linux, macOS and Windows and holds
a conversation with it.

For Ollama, take the hashes from the `sha256sum.txt` of its release, and list the archives: the path of the program in
them is in the row. Overdeck does not download the add-on for AMD cards (`ollama-linux-amd64-rocm.tar.zst`), so the
Ollama that it installs does not use an AMD card. A user with one installs Ollama with its own installer, and Overdeck
then uses that copy.

For Git on Windows, also raise the build number (`windowsGitAsset(2, …)` is `v2.56.1.windows.2`). `SOURCE.txt`
takes its links from the same number, so check that they open. Then run the job `packed-app` on Windows:
PortableGit reads its arguments by position, and ignores every one after `-gm2` (`unpackPortableGit` in
`download.ts`).

## Publish a new Git for Linux

No published portable Git works everywhere: `desktop/dugite-native`, which Overdeck uses on macOS, needs
the system's `libcurl.so.4`, so its HTTPS fails on a clean Debian. Overdeck builds its own with
`.github/workflows/git-static-build.yml`: Git, curl and Mbed TLS, linked statically against musl. It has no
Perl, Python, Tcl/Tk, gettext or WebDAV push. It knows no certificate folder, so Overdeck runs it through a
small script, `tools/bin/git`, which names the computer's own CA file or one that Overdeck writes.

1. In the workflow, set `GIT_VERSION`, `CURL_VERSION` and `MBEDTLS_VERSION` with their source hashes, or raise
   `GIT_BUILD` to build the same versions again. Merge that change.
2. The operator approves the publication. Agents may not publish releases on their own.
3. Push the tag `git-static-v<GIT_VERSION>-<GIT_BUILD>` on that commit. The workflow refuses a tag that names
   other values. It builds both architectures, clones over HTTPS in a clean Debian, and publishes a prerelease
   that is never marked Latest.
4. Check each archive:

   ```bash
   gh attestation verify git-static-linux-x86_64.tar.gz -R eltmon/overdeck
   sha256sum git-static-linux-x86_64.tar.gz   # equals its line in the release's SHA256SUMS
   ```

5. Raise the pin as above. Never delete a release that a published Overdeck version still downloads from.
