#### Fixed

- **Browser uploads:** a file an agent uploads into a page is now read once, checked against the agent's allowed folders at the moment it is opened, and passed to the page as its contents. Only regular files can be uploaded, and one upload takes less than 50 MiB. ([#6231](https://github.com/eltmon/overdeck/issues/6231))
