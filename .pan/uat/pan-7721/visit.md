# Test machine, tunnel and the operator's visit (WI-3)

2026-12-28, times in UTC.

## Machine G

- Home `~/.overdeck-google-chat-check`, link `/tmp/odk-gc`, port 3415, tmux socket `overdeck-gc`, wrapper `gc`. Built from this branch at `860ecc6bfff`, whose product code is `main` d2acac80903 (with #7720). Deacon on.
- `config.yaml` is a copy of the main one without `tracker_keys` and `integrations`, and with Traefik off. **Also changed on G:** no `mcp` section, because the copy turned on Public MCP with the main dashboard's relay hostname; `harnesses.auto_update: false`; speech off.
- The main `config.yaml` and `projects.yaml` have the same SHA-256 digests before and after.
- **Deviation:** the project has the prefix `GCC` and its own clone, not `OGC`. PAN-7779 left an open pull request on `feature/ogc-1` in the same repository, and G must not take it over.
- **Deviation:** the repository has no CI job. GitHub answered 404 when the workflow file was sent, because the token has no `workflow` scope. A commit status `live-check` can stand in, as in PAN-7779.

- **Problem found at 20:43:** G read `~/.overdeck.env`, saw the operator's real issues, and its deacon tried to close out two of them. GitHub's look budget refused every attempt, and nothing was changed. Since 20:44 the wrapper `gc` puts an empty file over it with `bwrap`, for G's processes only, as PAN-6604 does. G then listed 3 issues, all its own.

## One run from start to pull request

| Time | What happened |
| --- | --- |
| 19:19:46 | `gc pan start` for the new test issue #4 |
| 19:19:52 | Planning session `planning-gcc-4` started |
| 19:21:01 | Plan finished |
| 19:21:11 | Work agent `agent-gcc-4` started by itself |
| 19:21:34 | Pull request #5 on `feature/gcc-4` opened |
| 19:22:14 | Review approved it. It was not merged. |
