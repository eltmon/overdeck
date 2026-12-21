# PAN-6964 — WI-2 live checkpoint

Live verification of the tstack skill pack against this host, through the
workspace CLI (`node $WS/dist/cli/index.js`, built from this branch's HEAD).
Host: this machine. Project: `overdeck`.

`WS=/home/eltmon/Projects/overdeck/workspaces/feature-pan-6964`
`CLI="node $WS/dist/cli/index.js"`
Scratch: `$WS/.tmp/pan-6964-live/` (gitignored `.tmp/`)

## Build

```
$ npm run build:contracts && npm run build:cli
✔ Build complete
```

`dist/cli/index.js` present and current.

## Add

```
$ $CLI skills pack add tstack --yes
Pack tstack
  Source       https://github.com/eltmon/tstack @ b4260d887cf22bd26617cdf86847138577d46414 (b4260d8)
  Adapter      plain
  License      MIT
  Skills       10 (6 opt-in: babysit-pr, council, full-send, full-stop, sol-loop, takeover)
  Executables  skills/babysit-pr/scripts/pr-wait
  Not applied  executables (1), project-mutating skills (6)
Adding a pack trusts this commit and enables nothing. Turn it on with: pan skills set --pack tstack on
Trusted tstack @ b4260d8.
```

```
$ $CLI skills pack list --offline --json
... tstack entry: "skills": 10, "adapter": "plain", "license": "MIT",
    "notApplied": ["executables (1)", "project-mutating skills (6)"]
```

Matches the FR-5 preview exactly.

## Project level

```
$ $CLI skills set --pack tstack on --project overdeck
tstack (pack): on at project overdeck

$ $CLI skills launch-settings --harness claude-code --cwd "$WS" --plugin-link "$WS/.tmp/pan-6964-live/project-link"
[launcher] deft: pack off; project not directive; read-only

$ ls "$WS/.tmp/pan-6964-live/project-link/tstack/skills"
catch-up
file-pr
leaving-pr-comments
modernize
```

Exactly the four default skills mounted; the six opt-in skills
(`full-send`, `full-stop`, `takeover`, `babysit-pr`, `sol-loop`, `council`)
are absent.

## Cleanup

```
$ $CLI skills set --pack tstack inherit --project overdeck
tstack (pack): inherit at project overdeck
```

End state: tstack registered at `b4260d8`, the project-level toggle back to
inherit (default). `.tmp/pan-6964-live/` is gitignored and was not committed.
