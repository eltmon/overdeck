#### Fixed

- **Messages to agents:** control characters in a message, other than tabs and line breaks, are replaced before the text reaches the agent's terminal, and a shared-session prompt that contains them is refused. ([#6231](https://github.com/eltmon/overdeck/issues/6231))
