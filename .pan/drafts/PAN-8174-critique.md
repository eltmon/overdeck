plan-digest: 36796f0ad022074be774b0a281a3fc2006cb498b393dd787f951bbd4f3eea7f9

## blocks-the-design: Compose failure skips the required network removal

The request's observed case is `docker compose down` failing with “Resource is still in use” while Traefik remains attached. The proposed `releaseStackNetworks` runs `composeDownProject` before `removeComposeProjectNetworks` and returns an error on failure ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/.pan/drafts/PAN-8174.md), lines 140–151). `composeDownProject` reports a nonzero exit as `ok: false` ([stack-reclaim-docker.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/src/lib/workspace/stack-reclaim-docker.ts), lines 72–84 and 146–153). The existing teardown deliberately calls `removeComposeProjectNetworks` even after `down` fails ([docker.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/src/lib/workspace-manager/docker.ts), lines 235–240 and 269–274). As written, the new release can stop before the only operation that disconnects Traefik, leaving the original failure in place. Make network removal run after a `down` attempt when the project's containers are confirmed inactive; report failure from the final removal result. Add the fake-Docker case where `down` exits nonzero because Traefik holds the network.

## blocks-the-design: Full-tunnel VPN routes are ignored

The request requires a workspace subnet that does not collide with the user's VPN. The plan says it skips overlapping host routes ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/.pan/drafts/PAN-8174.md), lines 45–48), but its route reader explicitly drops both `/1` routes used by a full-tunnel VPN, and its test expects them to be ignored (lines 105–106 and 120–123). Every proposed private `/26` falls within one of those two routes. Docker's more-specific bridge route would divert traffic for that subnet away from the VPN. Keep the `/1` routes in the overlap check; when no safe range remains, use the stated fallback and eviction. Check VPN routes on every supported host, including Windows, before claiming collision avoidance.

## blocks-the-design: Memory reclaim preserves networks it was asked to return

The request says a stack stopped by memory reclaim gives its network back, with the shared proxy disconnected. The plan narrows this to networks without `ai.overdeck.subnet=own` ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/.pan/drafts/PAN-8174.md), lines 49–52 and 146–151), and `stop-and-return.ac2` explicitly preserves an own-subnet network after idle stop. This leaves the network and Traefik attachment in place for every newly created workspace, so the linked `reclaim-gives-network-back` criterion covers only old pool networks. Release the workspace network after the last container stops for both subnet kinds, then recreate it through the planned restore door. If the intent is only to free default-pool slots, state that narrower decision for the operator instead of treating it as coverage of the request.

## blocks-the-design: An unmarked network need not use Docker's default pool

`own-subnet.ac4` preserves a project's customized network, while the plan's FR-3 and D-4 classify every network without Overdeck's marker as consuming the default pool ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/.pan/drafts/PAN-8174.md), lines 39–52, 81–86 and 126–151). A Compose network with its own `ipam` subnet has no Overdeck marker, yet Docker did not allocate it from the default pool. The proposed pressure count will report false exhaustion, and an idle stop will remove this customized network through `removeComposeProjectNetworks`, which selects all networks with the project's Compose label ([docker.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8174/src/lib/workspace-manager/docker.ts), lines 72–84). Distinguish pool-allocated networks from project-configured subnets before counting or releasing them; test a customized `ipam` network beside an ordinary workspace network.

```json coverage
[
  { "id": "stopped-idle-stack-candidate", "result": "same-as", "behavior": "idle-stack-is-candidate" },
  { "id": "reclaim-releases-network", "result": "same-as", "behavior": "reclaim-gives-network-back" },
  { "id": "workspace-networks-avoid-default-pool", "result": "same-as", "behavior": "no-limit" },
  { "id": "deferred-start-needs-you", "result": "covered", "item": "waiting-start-seen", "criterion": "waiting-start-seen.ac1" },
  { "id": "deferred-start-ticket-state", "result": "covered", "item": "waiting-start-seen", "criterion": "waiting-start-seen.ac3" },
  { "id": "containerless-start-progresses", "result": "covered", "item": "start-without-containers", "criterion": "start-without-containers.ac1" },
  { "id": "docs-and-changelog", "result": "covered", "item": "docs" }
]
```

```json expected-behaviors
[
  {
    "id": "deferred-start-needs-you",
    "expected": "After the second failed retry, a deferred start appears under Needs you with a plain explanation and one button.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "after the second failed retry it appears under Needs you, in plain words with one button"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "waiting-start-seen",
      "criterion": "waiting-start-seen.ac1"
    }
  },
  {
    "id": "deferred-start-ticket-state",
    "expected": "The ticket visibly says that its start waits for room in Docker, rather than appearing never started.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "and on the ticket (\"waits for room in Docker\"). It must not look like a ticket that nobody has started."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "waiting-start-seen",
      "criterion": "waiting-start-seen.ac3"
    }
  },
  {
    "id": "containerless-start-progresses",
    "expected": "When a start needs no containers and the project allows it, work starts despite unavailable workspace networks.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A start that needs none (most work on Overdeck's own code) goes on without them instead of waiting, if the project allows it."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "start-without-containers",
      "criterion": "start-without-containers.ac1"
    }
  },
  {
    "id": "docs-and-changelog",
    "expected": "Users can find documentation and a changelog entry for the new workspace network and deferred-start behavior.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Docs and a changelog entry belong to it."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "docs"
    }
  }
]
```
