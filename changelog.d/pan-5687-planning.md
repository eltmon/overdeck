#### Fixed

- **Command Deck planning routes reject malformed issue IDs:** the planning routes now refuse an issue ID that is not a plain `PREFIX-123` (or Rally) ID, and the status review reads git without a shell. Before, an ID carrying shell syntax could run a command on this machine. ([#5687](https://github.com/eltmon/overdeck/issues/5687))
