---
name: workspace-add-repo
description: Add repositories to the current progressive polyrepo workspace, or attach another registered project to an issue
---

# Add Repos to Workspace

Use this when you need to work on repos that aren't in the workspace yet.

## Usage

Run from the workspace root:

```bash
pan workspace add-repo <workspace-id> <repo-name> [repo-name...]
pan workspace add-repo <workspace-id> --group <group-name>
pan workspace add-repo <workspace-id> --new <git-url>
```

Examples:

```bash
# Add specific repos
pan workspace add-repo int-123 int-provider-a int-canonical-to-hs

# Add a named group
pan workspace add-repo int-123 --group simphony

# Add all configured repos
pan workspace add-repo int-123 --group all

# Register a repo created as part of this issue
pan workspace add-repo int-123 --new git@github.com:acme/new-service.git
```

## How to decide which repos you need

1. Read `repo-map.md` in the meta repo for architecture and repo descriptions
2. Read `repo-groups.yaml` for available groups
3. Add only the repos you need — you can always add more later

## After adding repos

The new repos appear as subdirectories in the workspace with feature branches ready.
Run git commands inside each repo subdirectory.

## New deliverable repositories

Run `--new <git-url>` before cloning or committing in a repository created during the issue. Overdeck clones the project-level source repo, creates the issue feature worktree, and registers it so review, inspection, and merge include it.

If the repo name inferred from the URL is not suitable, pass the workspace directory name before `--new`:

```bash
pan workspace add-repo int-123 service --new git@github.com:acme/new-service.git
```

## Attach another registered project

When an issue needs work in a second registered project, attach that project as a member worktree:

```bash
pan workspace add-repo <ws> --project <key>
pan workspace add-repo svc-42 --project deploy --dry-run   # plan only, creates nothing
```

- Use the form with `--project <key>` alone: no repo names, `--group` or `--new`. Overdeck then creates a `feature/<issue>` worktree of project `<key>` beside the home workspace and prints its path, branch and PR target.
- The home-key exception: when `<key>` is the issue's own home project, the command attaches nothing. It keeps the old polyrepo meaning, so `--project` only names the project that owns the workspace.
- `--project` together with repo names, `--group` or `--new` also keeps the old meaning: it overrides the home project for the polyrepo add.
- Attach before work starts: the member set freezes at the first task claim or PR. If the plan is already finalized, it must be finalized again after the attach: the planner or the operator runs `pan plan finalize`; a work agent stops and asks for re-planning, because finalize refuses it. A plan never attaches a project; the plan's `memberProjects` must match the attached set.
- To create the home workspace and members in one step, use `pan workspace create <issue> --member-project <key>` (repeatable, local workspaces only, no `--docker`).

### Detach a member attached by mistake

```bash
pan workspace remove-repo <ws> --project <key>
```

This is operator-only. It refuses unless the member is clean, is not the home project, has no commits since it was created, and has no active claim, PR or landed member. It unregisters only that checkout, and the plan must be finalized again. Agents do not run it; ask the operator.

## Notes

- An unknown repo name without `--new` fails instead of silently reporting success
- Meta repos (symlinked) are readonly — do NOT commit changes to them
- Use `--dry-run` first to see what would be added without making changes
