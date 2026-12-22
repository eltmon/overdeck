plan-digest: 5c3e7d793f7f8062180585392b4d1405d5486409414610687053c36e9cb2f8b8

## blocks-the-design: A LAN caller can impersonate Funnel ingress

The PRD's D-6a validates the *syntax* of `publicClientIp`, but the proposed `signInOriginOf` takes the public-ingress branch before checking the TCP peer. `publicIngressOf` classifies any untagged request carrying `Tailscale-Funnel-Request` as `funnel` (`src/dashboard/server/public-ingress.ts:55-57,77-80`), and `publicClientIp` then takes the first caller-supplied `X-Forwarded-For` value (`:90-100`). The global gate also uses that classification (`src/dashboard/server/remote-request-gate.ts:215-224`); when Funnel MCP is enabled, `/oauth/mcp/authorize` reaches the handler. Thus a direct LAN peer at `192.168.1.50` can send both headers and make the card say “over Tailscale Funnel (203.0.113.9)” instead of “from another device (192.168.1.50)”. The new route tests exercise Funnel only from loopback (`src/dashboard/server/__tests__/mcp-oauth.test.ts:403-427` and WI-1), so they would miss this case.

Smallest change: in the OAuth origin calculation, accept header-based Funnel origin only from the local proxy peer expected by Funnel; classify an untagged non-loopback peer as direct regardless of the header, and use its TCP address. Keep relay and gateway socket tags authoritative. Add a LAN-peer test with forged Funnel and X-Forwarded-For headers through the real gate with Funnel MCP enabled.

## blocks-the-design: A remote Traefik client displays the proxy address

D-6's `directCallerIp` uses `X-Forwarded-For` only for literal loopback peers. The managed Traefik reaches the server from a Docker-bridge address (`src/dashboard/server/routes/dashboard-auth.ts:489-504`), and its port can intentionally bind all interfaces when `traefik.bind` is `all` (`src/lib/traefik.ts:243-245,274-278`). For a remote browser reaching that Traefik, `isTrustedLocalCaller` correctly rejects the nonlocal last forwarded address (`dashboard-auth.ts:408-417,528-533,578-587`), but the proposed helper returns Traefik's bridge IP instead of the browser's IP. The card, Bots row, CLI and documentation would then present the proxy address as the other device's address.

Smallest change: for a peer verified as the managed Traefik, read and validate its last `X-Forwarded-For` entry even when the peer is not loopback; keep ignoring that header for arbitrary non-loopback peers. Add a test for a managed-Traefik peer forwarding a remote LAN client, alongside the existing spoofed-header case for an ordinary LAN peer.
