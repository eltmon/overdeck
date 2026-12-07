#### Fixed

- **Project config:** a project `.pan.yaml` can no longer choose a harness binary path (`kimiCode.binaryPath`, `acp.kimi.binaryPath`), a provider's harness (`models.providers.<provider>.harness`), a permission mode (`claude.permissionMode`, `codex.permissionMode`, `acp.permissionMode`) or the editor command (`ui.open_in_editor_command`). Overdeck ignores these keys in a project file; they stay in `~/.overdeck/config.yaml`. ([#6231](https://github.com/eltmon/overdeck/issues/6231))
