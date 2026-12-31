# Overdeck Dev Container Template

> ⚠️ **WORKSPACE CONTAINERS ONLY** - This is for isolated workspace testing, NOT the main dashboard.
>
> | Component | How it runs |
> |-----------|-------------|
> | **Main dashboard** (`src/dashboard/`) | Directly on host via `npm run dev` |
> | **Workspace testing** (`workspaces/feature-XXX/`) | In Docker containers (this template) |
>
> The main dashboard you use for development always runs on your host machine.
> These containers are only for agents to test their changes in isolation before merging.

## Current Status

✅ **READY** - Container setup is functional.

The docker-compose template now properly mounts the entire project directory and shadows
node_modules to handle cross-directory imports correctly.

---

## Structure

```
.devcontainer-template/
├── Dockerfile                              # Node.js 20 Alpine with dev tools
├── docker-compose.devcontainer.yml.template  # Frontend + Server services
├── devcontainer.json.template              # VS Code devcontainer config
├── dev.template                            # Convenience script for ./dev up
└── README.md                               # This file
```

## How It Works (When Enabled)

When `pan workspace create PAN-XXX` is run:

1. Creates git worktree at `workspaces/feature-pan-xxx/`
2. Copies this template to `workspaces/feature-pan-xxx/.devcontainer/`
3. Replaces `{{FEATURE_FOLDER}}` placeholders with `feature-pan-xxx`
4. Creates `dev` symlink for convenience script
5. Starts Docker containers with Traefik routing

## Services

Workspace creation starts only `dev`. The other services carry
`profiles: [ui]` (PAN-6449) and start only when something asks for the
workspace UI — the wake host, the Command Deck's start-app action,
`pan workspace up <ISSUE> --ui`, a test-role agent spawn, or a batch UAT
stack — via `docker compose -f <compose file> --profile ui up -d`.

| Service | Description | URL | Profile |
|---------|-------------|-----|---------|
| frontend | Vite dev server with HMR | `https://{{FEATURE_FOLDER}}.overdeck.localhost` | `ui` |
| server | Express API with tsx watch | `https://api-{{FEATURE_FOLDER}}.overdeck.localhost` | `ui` |
| dev | VS Code attach container | - | - |
| init-perms | One-shot: chowns the `container-node-modules` volume as root; `network_mode: none` | - | `ui` |
| init | One-shot: `bun install` and server build; on `devnet` | - | `ui` |

### Networks

The stack has one network, `overdeck-<FEATURE_FOLDER>_devnet`, and joins
the external `overdeck` network. Overdeck creates `_devnet` right before
`docker compose up`, with a subnet of its own and Compose's labels, so it takes
no address range from Docker's pool (PAN-8174). It leaves a network alone that is
`external` or has settings of its own, such as `ipam` or `driver_opts`; Compose
creates that one as the file says. When you run `docker compose up` by hand on a
new stack, Compose creates `_devnet` from Docker's pool. Every service in this template must list at
least one named network under `networks:` or set `network_mode:`. Because the
other services already use `devnet`, a service with neither (or with an empty
`networks:`) makes Compose create an extra `<project>_default` network, and
each one can use one of Docker's ~31 bridge subnets (PAN-4663). Stacks rendered
before the fix keep their empty `_default` network until their next rebuild or
teardown removes it.

Compose registers each service's name (`server`, `frontend`, `dev`) as a DNS
name on every network that service joins, including the shared `overdeck`
network — so the bare name `server` resolves to every running stack's server,
not just this one. The frontend therefore proxies to
`http://api-{{FEATURE_FOLDER}}:3013`, an alias the `server` service declares
on `devnet` only (PAN-5330). Any new service-to-service URL added to this
template must use a `devnet`-scoped alias, never a bare service name. A
running stack picks up this kind of change only when `.devcontainer/` is
re-rendered — `pan workspace rebuild <issue>`, a new workspace, or a new UAT
stack. `./dev rebuild`, `./dev up`, `docker compose up -d` and
`docker restart` reuse the already-rendered file and keep the old target.

## Usage

### Via Convenience Script

```bash
cd workspaces/feature-pan-xxx/
./dev up        # Start containers and wait for health
./dev logs      # Tail logs
./dev down      # Stop containers
./dev rebuild   # Rebuild from scratch
```

### Via Overdeck CLI

```bash
# Create workspace with Docker containers
pan workspace create PAN-103

# Access the feature
open https://feature-pan-103.overdeck.localhost
```

### VS Code Dev Containers

1. Open VS Code in the workspace
2. Command Palette → "Dev Containers: Reopen in Container"

## Requirements

- Docker
- Overdeck Traefik running (`~/.overdeck/traefik/`)
- `overdeck` Docker network created
- Wildcard certs for `*.overdeck.localhost`

## Resolved Issues (PAN-109)

The following issues have been addressed:

1. ~~**Cross-directory imports**~~: Fixed by mounting entire project and shadowing node_modules
2. **Volume permissions**: Named volumes must be pre-created with correct ownership
3. ~~**Port mismatch**~~: Templates now use correct ports
