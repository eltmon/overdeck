# Custom OpenAI-compatible gateways

Developer notes for PAN-8204. The user's page is
[Run a role on your own gateway](../../configuration/model-routing.mdx#run-a-role-on-your-own-gateway).

A gateway model has three spellings, and `src/lib/fleet/gateway-model-id.ts` is
the only place that converts them:

| Where | Spelling |
| --- | --- |
| Settings, roles, `--model`, agent state, cost ledger, Agents Directory | `custom:acme/vendor/model` |
| Provider id in a harness registry, a transcript and the ledger | `custom-acme` |
| The request to the gateway | `vendor/model` |

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `models.providers.custom.<name>` in the global `config.yaml` | `src/lib/config-yaml/gateways.ts` (validation), `src/lib/settings-api-gateways.ts` (save) | `PUT /api/settings/custom-gateways`, or the operator's editor |
| The key, `<overdeck home>/secrets/gateways/<keyRef>` (0600 in a 0700 directory) | `src/lib/fleet/gateway-keys.ts` | the same route, or the operator's answer to `request_secret` |
| The model list (60 s, in memory). After that, the last known list stands in until the new answer is there, and the pickers' answer has the header `x-overdeck-gateways-pending: 1` | `src/lib/fleet/gateway-catalog.ts`, `catalogGateway` and `readyGatewayRows` | nobody; it is read from the config or `GET <baseUrl>/models` |
| The entry in the harness's model registry | `src/lib/fleet/gateway-launch.ts`, `provisionGatewayModel` | each launch; it holds the name of the key's variable, not the key |
| `cost_events.cost_basis` | `src/lib/fleet/gateway-cost.ts`, `gatewayCharge` | the two transcript readers: `src/lib/costs/reconciler.ts` and `src/lib/cost-parsers/ohmypi-parser.ts` |

A bad config entry does not stop the config load. It is left out, and its reason
is kept in `problems`, which Settings and a refused launch show.

## The pickers do not wait

`GET /api/settings/available-models` answers what is known now
(`getReadyModelsApi`). While a gateway is still being asked, the answer has the
header `x-overdeck-gateways-pending: 1`. The browser
(`src/dashboard/frontend/src/lib/modelCatalogRead.ts`) then sends one
`?wait=gateways` read, which ends after every gateway has answered or its 5
seconds are over. If that read brings other gateway models, `modelCatalogChanged()`
makes every mounted picker read its lists again. Settings calls the same function
after a gateway save and after "Check again". `invalidateAvailableModelsCache()`
only drops the caches: every settings autosave calls it.

Until the wait read ends, a stored `custom:` model counts as present
(`loadStoredModel`). If it is not in the late list, the composer takes the default.

## Launch

`launchGateway(model, harness)` is the one resolver. Roles and conversations
reach it through `getProviderExportsForModel` (`src/lib/agents/provider-env.ts`);
`pan worker run`, `POST /api/workers` and `delegate_task` reach it earlier,
through `checkWorkerGateway` (`src/lib/agents/worker/model.ts`), so that a refusal comes before a worker directory
exists. It checks the harness (`HarnessCapabilities.customGateway`), the gateway
and its model, and the key. It never answers with another model.

The key travels in the launcher script (0700) and nowhere else.
`getProviderEnvForModel` answers `{}` for a gateway, because tmux gets the pane
environment as arguments that `ps` shows. The launcher also unsets every other
`GATEWAY_*` variable, so a child has the key of its own gateway only.

To let another harness use gateways, declare `customGateway: true`, give its
launcher the address, the variable's name and the exact model id, and add it to
`gateway-launch.test.ts`. Set the flag only after a run against a loopback
server: pi binds a model id that its registry does not know to another provider.

## Requester and approver

The **requester** is whoever starts a run: a conversation, a role, a worker's
parent. It chooses among gateways that exist. The **approver** is the operator,
with an authenticated dashboard session or the root credential:

- `PUT /api/settings/custom-gateways` needs the `admin` scope and the mutation
  check (`rejectUnsafeDashboardMutationRequest`). Agent tokens do not have that
  scope.
- `POST /api/agent-requests/:id/secret` accepts only the root credential. When
  the name is the `keyRef` of a configured gateway, the value goes to the key
  store, and the agent gets no path to it.
- `stripProjectSecurity` drops `custom` from a project's `.pan.yaml`.
- `isolatedLaunchRefusal` stops an isolated agent from starting pi or omp, which
  have no OS sandbox.

Chat text, task ownership, a schedule and worker ancestry grant none of this.

## Cost

`cost_basis` is `reported`, `estimated`, `unknown`, or NULL for a call that went
through no gateway. The registry entry has prices of 0, so a transcript total of
0 means "not known" unless pi set `totalFromProvider`. pi 1.12 sets it only for
OpenRouter addresses and omp 17.4 has no such field, so most gateways show an
estimate. The request id is `<session>#<entry>` for pi's worker transcripts and
`ohmypi:<session>:<entry>` for `agents/<id>/sessions/`, because some servers give
every answer the same id; reading a transcript again therefore adds nothing.
`src/dashboard/server/services/agent-directory-gateway-usage.ts` puts the totals
on the directory entries, and one unknown call makes a total unknown.

Two readers walk `agents/<id>/sessions/`. The dashboard sweep
(`cost-reconcile-service.ts`, source `ohmypi`, `src/lib/costs/ohmypi-collector.ts`)
runs every 5 minutes, also when only conversations run. Cloister's reconcile runs
while a native agent does. Both make their rows with `ohmypiSessionCostEvents`,
so whichever comes second adds nothing.

## Tests

| Item | Tests |
| --- | --- |
| Catalog: validation, key store, discovery, redirects, the lists that do not wait | `src/lib/fleet/__tests__/gateway-catalog.test.ts` |
| Pickers: wait read, refresh event, policy batches | `src/dashboard/frontend/src/lib/__tests__/modelCatalogRead.test.ts` |
| Pickers: late rows and the stored model | `ModelPicker.test.tsx` (chat), `ModelPicker.render.test.tsx` (shared) and `HomeComposer.test.tsx` in `src/dashboard/frontend/src/components` |
| Launch: worker by CLI and MCP, role, refusals, where the key is | `src/lib/fleet/__tests__/gateway-launch.test.ts` |
| Usage: charge, both readers, ledger, sweep, directory | `src/lib/fleet/__tests__/gateway-cost.test.ts` |
| Usage on the screen, Settings panel with overlapping saves, picker | `src/dashboard/frontend/src/components/Agents/directory/__tests__/gateway-usage.test.tsx` |
| Routes, with the header and the wait read | `src/dashboard/server/routes/__tests__/settings-gateways.test.ts` |
| Settings and directory in a real browser, desktop and phone width (run by hand after `npm run build`) | `src/dashboard/frontend/tests/pan-8204-gateways.spec.ts` |

The launch tests run the real launcher script with a stand-in for `pi` against a
loopback server. pi 1.12.0 and omp 17.4.1 were also run by hand against one, with
their own home directories. No hosted gateway was tried: LiteLLM, vLLM, Portkey
and OpenRouter as a custom gateway are unverified.
