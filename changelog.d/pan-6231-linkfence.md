#### Fixed

- **Linked machines:** an agent on a linked machine, or any request over an agent-fenced link, can change only the work its own machine started on the other machine; every other write there is refused, and reading is unchanged. ([#6231](https://github.com/eltmon/overdeck/issues/6231))
