#### Fixed

- **The workspace clean preview no longer runs file names as commands:** opening the clean preview compared each file with git through a shell, so a file whose name contained shell syntax, for example one committed on a contributor's branch, could run a command on this machine. Git now runs without a shell. ([#5687](https://github.com/eltmon/overdeck/issues/5687))
