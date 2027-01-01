---
name: pan-projects
description: "pan project <subcommand> — add, rename, remove, and manage Overdeck-monitored projects"
triggers:
  - pan projects
  - add project
  - remove project
  - rename project
  - list projects
  - manage projects
  - register project
allowed-tools:
  - Bash
  - Read
---

# Project Management

## Overview

This skill guides you through managing projects with Overdeck. Projects must be registered before Overdeck can create workspaces and spawn agents for them.

## When to Use

- Adding a new project to Overdeck
- Listing managed projects
- Renaming a project's display name
- Removing a project from Overdeck
- Setting up project-to-tracker mappings

## Core Concepts

**Project**: A local git repository that Overdeck manages
**Workspace**: Isolated environment created within a project for an issue
**Mapping**: Link between tracker project/repo and local project path

## Commands

### Add a Project

```bash
# Basic: Register a project with auto-detected name
pan project add /path/to/your/project

# With explicit name
pan project add /path/to/your/project --name myproject

# With Rally project mapping (for per-project Rally scoping)
pan project add /path/to/hsv3 --name "HSv3" --rally-project "/project/822404704163"

# Example
pan project add /home/user/projects/my-app --name myapp
```

`pan project add` prints first what the project still needs: a missing issue tracker, and default quality gates that cannot pass because `package.json` has no `typecheck` or `lint` script.

### Write the Quality Gates That Fit

```bash
pan project finish-setup myproject --script-gates
```

This writes one gate for each of the scripts `typecheck`, `lint` and `test` in `package.json`. It never changes `quality_gates` that are already set, and it also works for a project registered earlier. Run it only when the operator accepts the gates.

### List Projects

```bash
pan project list
```

Output:
```
Registered Projects:
  myapp       /home/user/projects/my-app
  backend     /home/user/projects/backend
  frontend    /home/user/projects/frontend
```

### Rename a Project

```bash
pan project rename myproject "My Project"
```

This changes only the display name (`My Project`), the human-facing label shown in Overdeck.

### Rename a Project's Registration Key

```bash
pan project rename-key myproject my-project --dry-run   # print what would move
pan down                                                 # the dashboard must be stopped
pan project rename-key myproject my-project
pan up
```

`rename-key` moves every store keyed by the registration key (overdeck.db rows, `projects.yaml`, the memory home, triggers, machine records, specialist and lock directories) and records the old key in the entry's `former_keys`, so old dashboard URLs redirect. The new key is lower case (`a-z`, `0-9`, `-`, `_`) and may not match another project's key or display name. If a step fails partway, re-run the same command to finish. A record lock left by a writer that is no longer running is stale: `--dry-run` lists it as `stale lock: <ISSUE>.lock (…)`, and the real run removes it. A lock held by a running process refuses the rename and names the issue and pid.

### Remove a Project

```bash
pan project remove myproject

# Example
pan project remove myapp
```

**Note:** This only removes the project from Overdeck's registry. It does NOT delete the actual project files.

### Add a Secondary Target Path (PAN-1990)

```bash
pan project add-target myproject --path /path/to/secondary/checkout
pan project add-target myproject --path /path/to/primary/checkout --primary
```

A project can have multiple target paths (e.g. a secondary worktree or mirror). `--primary` marks the given path as the primary target, demoting any previously-primary target — at most one target is primary at a time.

### Remove a Target Path (PAN-6697)

```bash
pan project remove-target myproject --path /path/to/secondary/checkout
pan project remove-target myproject --path /path/to/primary/checkout --primary
```

The target directory need not exist on disk — this is how you clear a stale row after the worktree behind it is gone. Removing the primary target needs `--primary`, since it leaves the project with no primary target. Either form only deletes the registry row; it never deletes files.

### Who Owns the Ticket Status (PAN-7108)

```bash
pan project status-owner myproject             # print the current owner and tracker
pan project status-owner myproject tracker     # Overdeck stops writing the ticket's status
pan project status-owner myproject overdeck    # back to the default
```

`status_owner: tracker` works only for a project whose issues live in Jira, Linear or Rally — a deploy pipeline or QA that moves the ticket through its own workflow. With it set, Overdeck never writes the ticket's status at start, `pan done`, merge handoff, close-out, reopen, reset or cancel; it still attaches pull request links on Jira and posts `pan done --comment` — except for a ticket gathered from existing PRs (PAN-6979), which gets neither, because its gathered-ticket rule skips those paths too. GitHub and GitLab projects refuse the setting, since their status is Overdeck's own labels and the closed state. `pan project show` prints `Ticket status: owned by Jira` (or Linear/Rally) when set, `written by Overdeck` otherwise.

### Keep the Tickets in Another GitHub Repository (PAN-8091)

```bash
pan project issues-repo myproject                       # print where the tickets and the code are
pan project issues-repo myproject acme/web-private      # the tickets are there, the code stays in github_repo
pan project issues-repo myproject --remove              # the tickets are in the code repository again
```

Use this to keep the issues of a public repository private. The command reads both repositories on GitHub and saves nothing when it cannot see one of them. A public tickets repository is saved with a warning. It refuses a project whose tickets are not on GitHub, a project of several repositories, a repository that holds the tickets of another project, and any change while a ticket has an open workspace. The project's settings in the dashboard and the Add-project dialog have the same field. Do not write `issues_repo` into `projects.yaml` by hand: nothing checks it there.

### A Folder Without Git (PAN-8091)

A project can be a folder without Git. `pan plan` and conversations work in it, and the plan stays in `workspaces/feature-<id>/.pan/`. `pan start` and `pan workspace create` refuse, because building needs a Git repository. Tell the person to run `git init` and make a first commit; do not do it for them.

### Share One Issue Prefix (PAN-7807)

```bash
pan project share-prefix analytics ACME                    # analytics joins the Jira project ACME of another project
pan project share-prefix analytics ACME --switch-tracker   # also when analytics reads its issues elsewhere today
```

Use this when the tickets of one Jira, Linear or Rally project belong to several repositories, each a registered project. The command copies the tracker, the Jira site or Rally project and the status owner from the project that has the prefix. Tickets that project already works on (a workspace, a draft or a spec) keep it as their home. Every other ticket needs a home before work can start. GitHub and GitLab prefixes are refused, because their issue numbers belong to one repository. `pan project add --tracker jira --linear-team ACME` does the same for a new project.

### Choose the Home Project of Tickets (PAN-7807)

```bash
pan project home ACME-1 ACME-3                       # list the home, the sharing projects and a suggestion
pan project home ACME-1=analytics ACME-3=monolith    # choose homes
pan project home --book <book-id>                    # the tickets of an order book that have no home
pan project home --book <book-id> --suggested        # save the suggested homes of those tickets
```

A ticket of a shared prefix runs in one project, its home. Without a home nothing starts for it. The command needs the running dashboard, never asks a question, and exits 1 when a ticket was refused. Add `--json` for one JSON document, and `--project <key>` when the order book belongs to another project than the current folder. A suggestion rests on a workspace, a branch, a draft, a spec or a label in exactly one of the projects. A home cannot be changed while the ticket has a workspace, a branch, an open pull request or attached projects in another one.

## Project Requirements

For a project to work well with Overdeck:

1. **Git repository**: Must be a git repo (has `.git/`)
2. **Clean state**: Should have a clean working tree for worktree creation
3. **Main branch**: Should have a main/master branch to branch from

### Optional Enhancements

| File | Purpose |
|------|---------|
| `CLAUDE.md` | Project-specific AI instructions |
| `.claude/skills/` | Project-specific skills |
| `dev` script | Start development containers |
| `docker-compose.yml` | Container orchestration |

## Project Configuration Files

### projects.json

Located at `~/.overdeck/projects.json`:

```json
[
  {
    "name": "myapp",
    "path": "/home/user/projects/my-app",
    "addedAt": "2024-01-15T10:30:00Z"
  }
]
```

### project-mappings.json

Located at `~/.overdeck/project-mappings.json`:

Maps tracker projects to local paths:

```json
[
  {
    "linearProjectId": "abc123",
    "linearProjectName": "My App",
    "linearPrefix": "APP",
    "localPath": "/home/user/projects/my-app"
  }
]
```

For GitHub:
```bash
# In ~/.overdeck.env
GITHUB_LOCAL_PATHS=owner/repo=/home/user/projects/my-app
```

## Workflow: Adding a New Project

### 1. Register the Project

```bash
pan project add /path/to/project --name myproject
```

### 2. Create project context (Recommended)

Create `.overdeck/context/project.md` with the following content. Leave native instruction files unchanged:
- Project overview
- Key directories
- Development guidelines
- Testing instructions

### 3. Set Up Tracker Mapping

For Linear:
```bash
# Edit ~/.overdeck/project-mappings.json
# Add entry mapping Linear project to local path
```

For GitHub:
```bash
# Add to ~/.overdeck.env
GITHUB_LOCAL_PATHS=owner/myrepo=/path/to/project
```

### 4. Verify Setup

```bash
# List projects
pan project list

# Check issues can be fetched
pan issues

# Create a test workspace
pan workspace create ISSUE-1
```

## Workflow: Project with Docker

If your project uses Docker for development:

### 1. Create a `dev` Script

```bash
#!/bin/bash
# dev - Start development environment
docker compose up -d
```

Make it executable:
```bash
chmod +x dev
```

### 2. Create docker-compose.yml

```yaml
version: '3.8'
services:
  app:
    build: .
    volumes:
      - .:/app
    ports:
      - "3000:3000"
```

### 3. Overdeck Integration

When you run `pan start ISSUE-1`, Overdeck will:
1. Create a workspace (git worktree)
2. Detect the `dev` script
3. Offer to start containers for the workspace

## Troubleshooting

**Problem:** `pan project add` fails
**Solution:**
- Ensure the path exists and is a git repository
- Check you have write permissions to `~/.overdeck/`

**Problem:** Workspaces created in wrong location
**Solution:**
- Verify project path in `pan project list`
- Check project-mappings.json for correct localPath

**Problem:** Agent can't find project context
**Solution:**
- Create `.overdeck/context/project.md` in the project
- Ensure project is registered with correct path

## Best Practices

1. **Use descriptive names**: `pan project add ... --name frontend` instead of `proj1`
2. **Keep mappings updated**: When moving projects, update both projects.json and mappings
3. **Add CLAUDE.md**: Helps agents understand your project
4. **Use project-specific skills**: Put custom skills in `.claude/skills/`

## Related Skills

- `/pan:config` - General configuration
- `/pan:tracker` - Set up issue tracker integration
- `/pan:docker` - Docker template setup
