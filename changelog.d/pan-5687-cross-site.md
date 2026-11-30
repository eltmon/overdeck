#### Fixed

- **Web pages can no longer drive the dashboard:** the dashboard now refuses a request that a browser sends from another site, including another `localhost` port. Before, any web page open in the operator's browser could post to dashboard routes that had no CSRF check, such as deep-wipe, merge and agent question answers. The pan CLI, hooks, agents, the desktop app and the dashboard itself are unaffected. ([#5687](https://github.com/eltmon/overdeck/issues/5687))
