#### Fixed

- **Closed a DNS-rebinding hole in the dashboard:** a web page whose domain re-resolves to this machine could read dashboard data such as settings and conversations. The dashboard now trusts a request with no credential only when its `Host` header names this machine: `localhost`, an IP address, a `*.localhost` name, the Docker host names, a Tailscale `*.ts.net` name, this machine's hostname, or a trusted origin. Add any other name to `OVERDECK_ALLOWED_HOSTS`. ([#5687](https://github.com/eltmon/overdeck/issues/5687))
