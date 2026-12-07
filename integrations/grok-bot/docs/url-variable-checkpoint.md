# Checkpoint: a plugin variable in the MCP `url`

Recorded 2026-12-06 (PAN-6237). This is a live test for the lead
conversation, run inside the Grok Bot app. The work agent did not run it.

## Why

The plugin's `mcp.json` must point at each user's own public MCP URL, so
the address comes from a plugin variable that the user sets under Plugins →
Configure. Grok's plugin docs show `${VAR}` placeholders only in `headers`
and `env`, never in `url`. Whether Grok Bot expands a variable inside `url`
is not documented, so two variants are ready to test.

## Variant A: the full URL (committed)

`mcp.json` in this package:

```json
"url": "${OVERDECK_MCP_URL}"
```

`.cursor-plugin/plugin.json` declares `OVERDECK_MCP_URL` (a required
string). The user pastes the whole URL, so it serves both relay URLs
(`https://<label>.mcp.overdeck.ai/mcp`) and Tailscale Funnel URLs
(`https://<machine>.<tailnet>.ts.net:8443/mcp`).

## Variant B: the relay label

`variants/label/mcp.json`:

```json
"url": "https://${OVERDECK_LABEL}.mcp.overdeck.ai/mcp"
```

`variants/label/variables.json` declares `OVERDECK_LABEL` (a required
string). The user types only the label. It serves relay users only.

### Swap in variant B

1. Copy `variants/label/mcp.json` over `mcp.json`.
2. In `.cursor-plugin/plugin.json`, replace the value of `variables` with
   the contents of `variants/label/variables.json`.
3. Install the plugin in Grok Bot from that tree.

Undo the swap afterwards; variant A stays the committed default until a
result says otherwise.

## What to record

Add one row per variant to [`verification.md`](verification.md), with the
Grok Bot version and the date, and pass or fail for each of:

1. Plugins → Configure shows the variable and accepts a value.
2. On first use, the sign-in page opens on the machine's host (the URL the
   variable produced).
3. "List my Overdeck conversations." answers through `list_conversations`.
4. Whether Grok Bot shows the plugin's `displayName` ("Overdeck").

Never record a token or a full approval code.

## What follows from the result

- **Only A works:** nothing changes; A stays the default.
- **Only B works:** B replaces A. Copy the variant files into place,
  commit, and change step 1 of "Grok Bot over Public MCP" in
  [`../README.md`](../README.md) to ask for the label.
- **Both work:** A stays the default, because it also serves Funnel URLs.
- **Neither works:** adding the URL as a custom MCP server in Grok Bot stays
  the documented route, and the plugin's `mcpServers` entry needs another
  approach.
