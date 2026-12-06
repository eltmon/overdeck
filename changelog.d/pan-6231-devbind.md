#### Fixed

- **Development server and local reverse proxies:** `pan dev` now serves its UI on `127.0.0.1` unless Traefik is enabled (set `OVERDECK_DEV_UI_HOST` to bind another address), a request that a local proxy forwards for a client on another machine always needs a credential, whatever `require_token_mint` says, and only a dashboard started with `pan dev` trusts the dev UI on port 3010. ([#6231](https://github.com/eltmon/overdeck/issues/6231))
