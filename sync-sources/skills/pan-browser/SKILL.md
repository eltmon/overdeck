---
name: pan-browser
description: "pan browser setup|status — ready this host for Overdeck's server-owned browser and check its engine"
triggers:
  - pan browser
  - browser setup
  - browser engine
  - chromium sandbox
allowed-tools:
  - Bash
  - Read
---

# Overdeck browser host

## Overview

Overdeck runs one Chromium browser on the dashboard's machine. Its tabs belong to a
conversation, an issue workspace, or nobody. Before the first tab, the host needs Playwright's
Chromium, and on Linux it may need a sandbox profile, shared libraries and fonts.
`pan browser setup` does all of it; `pan browser status` shows what is still missing.

## Quick Command

```bash
# Download Chromium as yourself and check the Linux host
pan browser setup

# Engine, tabs and Memory Saver; a failure prints a Fix: line and exits 1
pan browser status
```

## When setup asks for root

On Linux, setup prints `This needs root. Run:` followed by the exact command when the sandbox
is blocked (Ubuntu 23.10 and later), libraries are missing, or the host has no fonts. Show the
operator that command; it starts with `sudo`, so the operator runs it themselves. Under `sudo`,
setup writes `/etc/apparmor.d/overdeck-chromium`, loads it with `apparmor_parser -r`, and
installs libraries and fonts with `apt-get`. It never downloads as root.

## Reading a failure

`pan browser status` prints the engine's message, then `Fix: <command>`:

- `engine_not_installed` → `pan browser setup`
- `sandbox_blocked`, `missing_libraries` → the printed `sudo ... browser setup` command
- `running_as_root` → run Overdeck as a normal user, or set `browser.sandbox: false`
- `resource_pressure` → retry later, or `pan browser open --force`

See `configuration/browser.mdx` for every reason and the `browser:` config keys.
