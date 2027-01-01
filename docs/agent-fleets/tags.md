# Capability tags

Developer notes for PAN-8207. The user's page is
[Agents page: Capabilities](../../reference/agents-directory.mdx#capabilities).

The catalog says what a target of a delegation is good for: a role of this computer, a managed bot, or a registered external A2A
agent. It decides nothing about access. Being listed, being reachable and being granted are three separate facts. `selectable` needs the last two
and a target that takes work; no tag changes any of them.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `capability_values`: tags and description for each target and origin | `src/lib/fleet/tags-catalog.ts`, `writeValues` | the operator's edit, an import, the card of a registration |
| `capability_targets`: the revision of a target | the same module | every change, in the same transaction |
| `capability_history`: author, revision, before and after | the same module | the same; two triggers refuse an update and a delete |
| `capability_registry`: the one approved address, the validators, the last look and what was put aside | `src/lib/fleet/tags-import.ts` | an import, a look, the end of a registry |
| Name, purpose, computer and state of a bot | the bot record (PAN-8186) | `identity-directory.ts`; the catalog copies none of it |
| An external agent | its registration (PAN-8205) | `client-register.ts` |
| What a caller sees | nobody; it is derived on read | `src/dashboard/server/services/agent-directory-targets.ts` |

The shapes and the filter rule `matchesTarget` are in `packages/contracts/src/agent-directory.ts`.

## Identity

| Target | Id |
| --- | --- |
| Role | `<environment id>/role:<role>` |
| Managed bot | `<environment id of its computer>/mb_…`, its `qualifiedId` |
| External agent | `a2a/<registered id>` |

A name is never an id, so a rename keeps tags and history. Two targets can have one name. The list is ordered by name and then id.
Tags belong to the id, also of an external agent that is removed and added again. That is how the operator accepts a changed endpoint or key, and the new endpoint gets the
old tags on purpose: they grant nothing, and the operator can change them. The host of an external agent (`hostId`) is the first part of its registered id.
An agent or bot that PAN-8206 publishes to others keeps the id it has here, so there is no kind for published ones.

## Origins

| Origin | Tags | Description | Changed by |
| --- | --- | --- | --- |
| `operator` | yes | first choice | the edit route, by revision |
| `registry` | yes | second | an import only |
| `profile` | no | third: the role table or the bot's purpose | its own record |
| `card` | no | last | registering the external agent again |

A target has the tags of `operator` and `registry` together. An external agent writes its own card, so its skills never become tags, and the page, the CLI and
`list_agents` say that the description is its own claim. A description is kept on one line and without control characters.

`normalizeTag` gives a tag one spelling (`Mobile QA` is `mobile-qa`). Two spellings in one list are a `tag-collision`. `write` and `write:<vendor>`
are reserved: `writeTags` derives them from the [owner of a vendor](./owner.md), and they are stored nowhere. A value that looks like a credential is refused, and no message repeats it.

## Requester and approver

The **requester** asks for work and may read the list. A tag, a task text, a parent agent or a schedule gives them nothing. The **approver** is the operator in
their own sign-in: `directory.editor` needs a principal of kind `operator` with the right `administer`, which `authority-admission.ts` gives to no
token, not to the CLI's internal token either.

| Route | Scope | Who |
| --- | --- | --- |
| `GET /api/agent-directory/targets` | `read:state` | everybody with it, and a teammate; each gets their own list |
| `POST …/targets/edit`, `GET …/targets/history` | `admin` | the operator in person |
| `GET`, `DELETE …/registry`, `POST …/registry/preview`, `import`, `refresh` | `admin` | the operator in person |

`accessOf` decides from the credential, by the rules of the doors that start the work:

| Caller | Roles | Bots | External agents |
| --- | --- | --- | --- |
| Operator, CLI | seen, granted | seen, granted with `request` | seen, granted |
| Agent or conversation | seen, granted with `operate` | seen; granted only with a grant | seen, granted with `operate` |
| Isolated agent | the same | hidden | the same |
| Session of a managed bot | hidden | hidden | hidden |
| Teammate | hidden | only with a grant | hidden |
| Linked machine | seen, not granted | seen; granted only with a grant | hidden |

A hidden target leaves no trace: the answer has no total, a filter for a tag that only a hidden target has answers like one for a tag that nobody has, and edit and
history answer 403 alike for an id that exists and one that does not. The list is a help for choosing. The door that starts the work checks again.

## Edit

`edit` names the revision that the editor saw. When the target has another one, the route answers 409 `stale-revision` with the revision of now and
writes nothing. Values that are already so make no revision and no history. The page keeps what was typed, shows the values of now, and the reader decides.

## Import

1. `preview` reads the file and answers the changes, what is put aside, `digest` (of the file) and `version` (of the catalog). It writes nothing.
2. `approve` reads the file again and refuses when either is different (`registry-changed`, `stale-revision`). Then all changes and the approved address are one transaction.
3. `startRegistryRefresh` looks each hour, on the primary dashboard only, with `If-None-Match` and `If-Modified-Since`. While a row is put aside it reads the whole
   file, because a new bot can have the missing name. After a failure it waits 5 minutes, then twice as long each time, at most a day, also when the reason is on this side (`import-failed`). **Look now** counts as no failure and never moves the next look further away. A look that finds a slow or
   metered network (`NetworkPausedError`) is no failure.

An import replaces the values of origin `registry` and nothing else. It makes no target, no grant and no publication. The limits are 1 MB, 500 rows, 32 tags for each target and
15 seconds. A redirect is refused. `http://` is allowed only for this computer and the local network, and a link-local address never.

A row that cannot be used is put aside with a code, and its target keeps what was imported before:

| Code | Meaning |
| --- | --- |
| `unknown-target`, `ambiguous-name` | no target, or more than one, has this name, handle or id |
| `duplicate-name` | the name is there twice, or two rows name one target |
| `invalid-row`, `invalid-tag`, `reserved-tag`, `tag-collision`, `too-many-tags`, `invalid-description` | the row is not valid |
| `description-kept` | imported; the operator's own description still shows |
| `removal-held` | a row has no name, so it could be about any target, and nothing was taken away |

`names` in `capability_registry` keeps the name that the registry used for each target. So a target that is renamed here keeps its imported tags until the registry has the new name.

## Failures

A file that cannot be read, or that is no registry, changes nothing. The reason is kept in `problem` and stands on the page; its text is made here and never repeats
what the other side sent. The next look, by the timer or **Look now**, clears it.

## What is never kept

The tables hold ids, names, tags and descriptions. An address with a user name, a password or a query is refused, so no key gets into it. Nothing goes to telemetry but the names of
the list route, of `list_agents` and of the command.

## Test evidence

| Part | Test | It proves |
| --- | --- | --- |
| catalog | `src/lib/fleet/__tests__/tags-catalog.test.ts` | history with author, a renamed bot, who may edit, spelling, a card without effect, no grant or an offline target is not selectable |
| import | `src/lib/fleet/__tests__/tags-import.test.ts` | one revision for two imports, manual tags stay, every way to be put aside, every failure of the file, conflicts, addresses, conditional looks and waiting |
| door | `src/dashboard/server/routes/__tests__/agent-directory-targets.test.ts` | CLI and MCP tool find the same agents, a teammate learns nothing about others, 403 alike, 409 |
| view | `src/dashboard/frontend/src/components/Agents/directory/__tests__/tags-discover.test.tsx` | filter, reasons, conflict, drafts, member, empty and offline, registry |
| screen | `src/dashboard/frontend/tests/pan-8207-capabilities.spec.ts` | the built dashboard at desktop and phone width: keyboard, two editors, a registry on this computer that fails |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. No registry of another organization and no second computer was
tried: those are fixtures. The clickable mockup is `docs/design/pan-8207-capabilities-mockup.html`.
