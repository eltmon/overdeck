plan-digest: 4407cface2c50e35c4fa3679d1c4ce4bc095d8e8c0604d88430c69fad29c27a0

## sharpens-framing: The allowed home path test does not name the workspace

WI-5 asks the test to set `HOME` to a temporary home directory and `cwd` to the workspace, then expects `~/<path to the workspace>/a.ts` to be allowed. The existing fixture creates sibling directories: `workspace = <root>/ws` and `home = <root>/home/.overdeck` (`tests/scripts/agent-isolation-guard.test.ts:31-42`). The proposed `TARGET="$HOME${TARGET#"~"}"` expands `~/tmp/workspace/a.ts` to `<HOME>/tmp/workspace/a.ts`, not `/tmp/workspace/a.ts`; I reproduced that expansion in Bash. This example would make an otherwise correct guard fail its acceptance test. Specify an actual path relative to `HOME` that resolves into the workspace, such as `~/../../ws/a.ts` with the current fixture, or set `HOME` to a parent of the workspace in this test.
