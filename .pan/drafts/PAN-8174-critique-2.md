plan-digest: 70383dd2556d3772179febb312f94a574bd0cbc2707b8f1fe08e69a67372ee2e

## blocks-the-design: Reclaim keeps the new networks

The request says a stack stopped by memory reclaim “gives its network back.” D-4 in `.pan/drafts/PAN-8174.md`, lines 49–54, instead keeps every network outside Docker's default pools. WI-3, lines 164–166, and `stop-and-return.ac2` make that exception executable, so `reclaim-gives-network-back` and its link to `stop-and-return.ac1` overstate what the plan delivers. This is a deliberate product change, not a code detail for the implementer to decide. Remove the exception and test that idle stop and memory reclaim disconnect the proxy and remove an own-subnet network too, while retaining volumes.

## blocks-the-design: Network removal can report success without removal

WI-3 in `.pan/drafts/PAN-8174.md`, lines 159–163, defines success as an empty `remaining` array from `removeComposeProjectNetworks`. In `src/lib/workspace-manager/docker.ts`, lines 77–89, that function returns `removed: []` and `remaining: []` when Docker network discovery fails. The proposed release can therefore claim success while the network still occupies the pool. The converse also matters: Compose may remove the network before the helper lists it; the current eviction gate in `src/lib/workspace/bridge-pool-eviction.ts`, lines 413–418, treats an empty `removed` array as no capacity freed. Make discovery failure explicit and base release success and eviction retry on a verified before/after absence of the project's pool network. Test discovery failure and removal by Compose itself.

## blocks-the-design: VPN routes are missed off Linux

`own-subnet.ac2` promises to skip a subnet that overlaps a host route. WI-1 in `.pan/drafts/PAN-8174.md`, lines 107–112, gathers interfaces on every platform but reads routes only from Linux's `/proc/net/route`. A VPN can route a remote subnet through an interface whose own address is outside that subnet. On macOS and Windows, the proposed picker can assign the remote VPN subnet to Docker, contrary to the request's noncollision rule. Read the route table on those platforms as well, or decline to choose an own subnet when routes cannot be checked; add platform route tests.

## blocks-the-design: The fallback reuses the exhausted pool

D-3 in `.pan/drafts/PAN-8174.md`, lines 45–48, tries only `10.213.0.0/16`, `10.87.0.0/16`, and `172.16.0.0/16`, then silently lets Compose allocate from the same default pool when none is free. WI-1, lines 113–119, and `own-subnet.ac5` require that fallback. A VPN with routes for `10.0.0.0/8` and `172.16.0.0/16` excludes all three ranges; on the full-pool host in the request, the next start reaches the original “fully subnetted” failure. Expand selection to safe available private ranges and specify a visible capacity failure when no noncolliding subnet exists, rather than quietly returning to the exhausted pool. Test that full-pool plus overlapping VPN routes never attempts an unallocated Compose network.

```json coverage
[
  { "id": "stopped-stack-released-for-rebuild", "result": "covered", "item": "stop-and-return" },
  { "id": "reclaim-returns-network", "result": "same-as", "behavior": "reclaim-gives-network-back" },
  { "id": "workspace-networks-avoid-pool-limit", "result": "same-as", "behavior": "no-limit" },
  { "id": "deferred-start-needs-you", "result": "same-as", "behavior": "deferred-start-needs-you" },
  { "id": "deferred-start-ticket-state", "result": "same-as", "behavior": "deferred-start-ticket-state" },
  { "id": "containerless-start-progresses", "result": "same-as", "behavior": "containerless-start-progresses" },
  { "id": "docs-and-changelog", "result": "same-as", "behavior": "docs-and-changelog" }
]
```

```json expected-behaviors
[
  {
    "id": "stopped-stack-released-for-rebuild",
    "expected": "A stopped workspace stack for an open ticket with an idle agent can give up its network, and its next user can rebuild it.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A stopped stack of an open ticket whose agent is idle is a candidate; its next user rebuilds it."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "stop-and-return"
    }
  }
]
```
