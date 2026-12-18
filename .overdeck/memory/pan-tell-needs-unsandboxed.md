---
type: reference
description: pan tell to a conversation fails inside the Bash sandbox; run it
  with the sandbox disabled
updated: 2026-10-28
---

From a sandboxed Claude Code Bash call, pan tell <conv> fails with 'Agent agent-<id> not running' and tmux list-sessions shows nothing, because the sandbox hides the overdeck tmux socket. The same pan tell conv-<name> "..." works with the sandbox disabled.

**Why:** cost several wrong turns on 2026-10-28 messaging the Fable session conv-20261028-55da.

**How to apply:** address the session as conv-<name> and run pan tell with the sandbox disabled.
