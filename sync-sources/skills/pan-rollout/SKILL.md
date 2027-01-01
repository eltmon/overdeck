---
name: pan-rollout
description: "pan rollout <status|retry|deployments|show|issue|holds|regression|recheck|clear-hold|sync> … — post-merge release coordination and deployed-revision verification"
triggers:
  - pan rollout
  - rollout status
  - rollout retry
  - release status
  - retry release
  - rollout deployments
  - release hold
  - regression draft
allowed-tools:
  - Bash
---

# pan rollout

Post-merge release coordination for projects with a `release:` config section.
This is distinct from `pan release`, which publishes npm stable/canary packages.

```bash
pan rollout status <issue-id>
pan rollout retry <issue-id>
```

## What It Does

`pan rollout status` prints the release set's overall `status` (`pending`,
`releasing`, `passed`, `failed`, `partial`, `rolled_back`, `skipped`) and each
configured component's key, release order, and current status.

`pan rollout retry` re-runs the release engine for the issue (health checks,
version checks, smoke tests, rollback if configured) and prints the resulting
status.

## When to Use

- After a merge, to see whether the coordinated release is in progress, passed,
  failed, partial, or rolled back.
- To manually retry a release after fixing a failed component or external
  deploy.

## Release Configuration

Projects opt in via `projects.yaml`:

```yaml
projects:
  - key: myn
    release:
      components:
        api:
          provider: kubernetes
          trigger: auto
          health_url: https://api.myn.example.com/health
          version_check: scripts/check-version.sh api
          smoke_test: scripts/smoke.sh api
          rollback: scripts/rollback.sh api
        frontend:
          provider: vercel
          trigger: auto
          depends_on: [api]
          health_url: https://myn.example.com/health
          smoke_test: scripts/smoke.sh frontend
        docs:
          provider: vercel
          trigger: skip
```

`trigger: auto` means Overdeck waits for the external deploy and verifies it;
it does not invoke the provider deploy itself. `trigger: manual` blocks and
requires an operator to release that component. `trigger: skip` excludes the
component from the plan.

## Deployed revisions

Projects that opt in with `verification.release` in `projects.yaml` record each GitHub deployment, its exact commit, the
merged changes it carries, and the result of the configured read-only checks.
This is separate from the `release.components` engine above: neither reads the
other, and a rollback from here is not built yet. A failed release places a hold that stops
automatic merges for the project until the operator clears it.

```bash
pan rollout deployments <projectKey> [--environment <name>] [--json]
pan rollout show <projectKey> <deploymentId> [--json]
pan rollout issue <issueId> [--json]
pan rollout holds [--json]
pan rollout regression <projectKey> <deploymentId>
```

- `deployments` lists the recorded deployments, newest first: ID, environment,
  commit, state (`pending`, `deployed`, `verified`, `failed`, `unknown`),
  reason and number of changes.
- `show` prints one deployment: its statuses, whether it is on the base branch,
  its changes, every check run (oldest first) and the regression draft path.
- `issue` prints where an issue's merged change is in each environment:
  `merged`, `deployed`, `verified`, `failed` or `unknown`.
- `holds` lists the active release holds; it prints `No release holds.` when
  there is none.
- `regression` prints the regression draft of a failed deployment, a proposed
  scenario to add to `.pan/scenarios.json` through a reviewed PR.

Write commands:

```bash
pan rollout recheck <projectKey> <deploymentId>
pan rollout clear-hold <projectKey> --reason "<why it is safe to resume>"
pan rollout sync <projectKey>
```

- `recheck` runs the checks of the current deployment again and prints the new
  check run (with `replay of` the previous one) and the state. Earlier check
  runs are kept. It exits 1 when the result is `failed`, and
  `No deployment <id> for <projectKey>.` when the deployment is not recorded.
- `clear-hold` removes the project's release hold so automatic merges resume,
  and logs who cleared it and why. `--reason` is required (1 to 500
  characters). Overdeck never clears a hold by itself, also not after a passing
  recheck.
- `sync` reads the newest 10 deployments of each configured environment from
  GitHub and verifies the newest finished one. Run it when the GitHub webhook
  is not subscribed to "Deployment statuses", or after a dashboard restart
  interrupted a check run.

A project without `verification.release.enabled: true` prints
`Release verification is off for <projectKey> (verification.release.enabled).`
