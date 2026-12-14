# PAN-6150 E-AC-5 and E-AC-6 (WI-10)

| Criterion | Status | Evidence |
| --- | --- | --- |
| E-AC-5: `stop` stops the agent and is confirmed in Linear | **passed** | LLC-4 below |
| E-AC-6: a non-allowlisted user's delegation is refused with an explanation, and nothing starts | **passed** | LLC-3 below |

Deviation: Linear numbered the issues by creation order. The stop check is `LLC-4` (the plan's `LLC-2`) and the refusal check is `LLC-3`.

## E-AC-5: stop from Linear (`LLC-4` "Stop check")

- Issue `31debce5-09b3-415c-8653-cea98753d80f`, created and delegated by the installer at `2026-12-14T15:45:43.814Z`.
- Session `19c713b3-cca1-4107-b1a5-890ff33d033d`, created `15:45:43.913Z`: "Sent to `<machine>`." (`6599a75b-b44c-4da4-8418-e42640e9f2d5`, 15:45:45.213Z), "Starting LLC-4 in Linear live check." (`cd08cec3-6b88-4b8f-9b30-45442c94a37d`, 15:45:45.474Z). The test machine ran `planning-llc-4` (status `running`).
- Stop: the installer clicked "Stop agent" in Linear's session panel at about `15:47:30Z`. Linear sent prompt activity `cd118b4b-346d-4ced-884e-74ab45d22923` (`signal: stop`) at `15:47:29.747Z`.
- Overdeck answered with response `dcf3c77d-8a75-475c-88d1-5bb8628ae564` at `15:47:31.769Z` (2022 ms later): "Stopped LLC-4. The workspace and branch are kept." Session status `complete`.
- Test machine afterwards: `lc pan status` lists `planning-llc-4` with `Status: stopped`; no `LLC-4` tmux session exists on socket `overdeck-lc`; `workspaces/feature-llc-4` and branch `feature/llc-4` remain.

## E-AC-6: refusal of a non-allowlisted user (`LLC-3` "Refusal check")

- The second Linear user (`938fd44c-1b71-48ed-a249-10f8cd7c832f`, not on the allowlist; see `install.md`) delegated `LLC-3` (`7506b65a-cb3d-459f-ba5a-73ce677fab6b`) to Overdeck from Linear's interface at about `2026-12-14T15:44:29.7Z`.
- Session `9fdbcf75-4feb-49ae-8cec-ee2ceb370756`, created `15:44:29.453Z`, creator `938fd44c-…`, final status `complete`:
  - prompt `6905cf00-2c6e-49a9-92b6-61d53c65221e` at `15:44:29.453Z`;
  - response `e802e057-61df-4528-b54a-212e8f5c41f8` at `15:44:30.179Z` (726 ms): "Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask `<installer>` to add you in Overdeck Settings → Anywhere → Integrations."
- No "Sent to" thought appeared, so the Worker refused before forwarding. On the test machine no `agent-llc-3` exists under `/tmp/odk-lc/agents` and no `workspaces/feature-llc-3` exists.
