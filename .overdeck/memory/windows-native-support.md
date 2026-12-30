---
type: project
description: "Overdeck on Windows is native, not WSL2 (operator 2026-12-30): for
  people who build only Windows apps; PAN-531"
created: 2026-12-30
updated: 2026-12-30
---

The operator decided on 2026-12-30 that Overdeck runs natively on Windows. **Why:** it should serve people who build only Windows applications; their agents need the Windows toolchain, PowerShell and Windows paths. The operator's former main desktop (Windows, 64 GB) is the test bed, one more place for agents, and also runs another program around the clock. **How to apply:** never answer a Windows gap with "use WSL2"; new hooks and launchers are Node programs without bash, jq or /proc; on a shared machine agents must leave room for other programs. Plan and cut: PAN-531; tools: PAN-8103.
