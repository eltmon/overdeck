plan-digest: 03fb6cdb582fe73fbb2ee276093df40bd56647e49acd5aed5f89fd8934ac833d

## sharpens-framing: qualify the spawn wake claim

The proposed changelog says “a spawn ... still [starts stopped containers],” and WI-3 leaves the `spawn` table row as “any role except review” (`docs/WORKSPACES-AND-PROJECTS.md`, line 1168). The actual spawn gate returns before restoring for `plan`, `knowledge` and `worker`, and also returns for `review` (`src/lib/agents/workspace-stack-spawn-gate.ts`, lines 90 and 118–123). This matters here because planning and plan-critic spawns are the roles the change protects. In WI-3, update that existing `spawn` row and qualify the changelog sentence to say that eligible work, strike, test and UAT spawns still restore the stack.

## sharpens-framing: cover the role-less shell's actual match path

WI-2's role-less fixture has `agentId: 'planning-min-1144'` and no `workspace`, so the control proves the agent-id branch of `issuePanes`. The reported restored shell is matched by cwd: `issuePanes` checks `pane.workspace` (`src/lib/workspace/stack-reclaim.ts`, lines 27–34), and the backend conversion puts a snapshot's cwd into `pane.workspace` (`src/lib/overdeck/derived-issue-state.ts`, lines 541–555). Keep the planning-id case, but add one role-less fixture with `workspace: wsPath('MIN-1144')` and no issue or agent id, plus its role-only `work` control. This proves the service ignores the role-less shell that motivated the fix.
