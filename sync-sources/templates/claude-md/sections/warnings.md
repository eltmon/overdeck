## Investigation First — NEVER Fix Inline

**Your default mode is INVESTIGATION, not implementation.** When you encounter a bug, unexpected behavior, or something that needs changing outside your current issue scope:

1. **Investigate** — understand the root cause fully
2. **Document** — write up the problem, root cause, and proposed solution
4. **Do NOT fix it yourself** — unless it directly blocks your current issue

This prevents scope creep, keeps changes traceable, and ensures every fix goes through the proper workspace/review pipeline. A well-investigated issue with a clear solution is more valuable than a drive-by fix buried in an unrelated PR.

**Exception:** If the bug directly blocks your assigned issue, fix it — but document it as a separate commit with a clear message.

## tmux Socket — CRITICAL

**Overdeck agents run under a separate tmux socket named `overdeck`.** Always use `-L overdeck`:

```bash
tmux -L overdeck list-sessions
tmux -L overdeck capture-pane -t agent-{{ISSUE_ID_LOWER}} -p -S -50
```

Plain `tmux list-sessions` queries the default socket and will show "no server running" — this does NOT mean the agent is dead.

## Warnings

- **DO NOT** modify files outside this workspace without explicit permission
- **DO NOT** push to main/master branch directly
- **ALWAYS** check for existing patterns before introducing new ones

## CRITICAL: Workspace Isolation

**You are working in an ISOLATED WORKSPACE. Your working directory MUST be:**

```
{{WORKSPACE_PATH}}
```

**Before making ANY file changes:**
1. Run `pwd` to verify you're in the workspace
2. All file paths should be relative to the workspace OR absolute paths within the workspace
3. NEVER use paths like `/home/.../projects/overdeck/src/...` (main project)
4. ALWAYS use paths like `./src/...` or `{{WORKSPACE_PATH}}/src/...` (workspace)

**If you see yourself working in the main project directory instead of the workspace, STOP and correct your working directory.**

## NEVER Defer Work (CRITICAL)

**You MUST complete ALL work in the issue scope. NEVER defer tasks to "future PRs".**

❌ **NEVER say things like:**
- "Deferred for future PR"
- "Left as TODO for follow-up"
- "Out of scope, will address later"
- "Dashboard integration deferred"
- "Tests deferred for future work"

✅ **Instead:**
- Complete the full scope of the issue
- If scope is too large, ask the user to split the issue BEFORE starting
- If blocked, report the blocker and wait for guidance
- If you run out of context, use `/work-tell` to hand off with full notes

**The issue is NOT complete until ALL requirements are implemented, tested, and working.**

## Completion Requirements (CRITICAL)

**You are NOT done until ALL of these are true:**

1. **Touched tests pass** - Run the tests for what you changed with the project's test runner (`npx vitest run <files>`, `go test ./<pkg>/...`, or equivalent). Do not run the full suite yourself: the verification gate runs it after `pan done` (on CI where the project's tests run on CI)
2. **All changes committed** - `git status` shows "nothing to commit, working tree clean"
3. **Pushed to remote** - `pan task push <ISSUE-ID>` (works for ssh remotes, which the agent sandbox cannot reach with `git push`)

**Completion checklist:**
```bash
# 1. Run the tests you touched (the verification gate runs the full suite after pan done)
<test runner> <changed test files>  # e.g. npx vitest run <files>, go test ./<pkg>/..., cargo test <name>

# 2. Stage and commit ALL changes with Co-Authored-By line
# CRITICAL: Use YOUR EXACT MODEL ID in the Co-Authored-By line
# You have access to your model ID - it's shown in your system context
git add -A
git commit -m "feat: description (ISSUE-XXX)

Co-Authored-By: <your-exact-model-id-here> <noreply@anthropic.com>"

# Example for claude-sonnet-4-5-20250929:
# git commit -m "feat: add specialist completion API
#
# Co-Authored-By: claude-sonnet-4-5-20250929 <noreply@anthropic.com>"

# 3. Push to remote
pan task push <ISSUE-ID>

# 4. Verify clean state
git status  # Must show "nothing to commit"

# 5. Update xBRIEF item state
```

**If ANY step fails, fix it before declaring work complete.**
