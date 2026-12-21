# @overdeck/xbrief

Open a local xBRIEF plan in your browser with Node.js 22 or later. The viewer runs without an Overdeck installation, project, tracker or account.

```sh
npx @overdeck/xbrief view "./Browser plan.xbrief.json"
npx @overdeck/xbrief edit "./Browser plan.xbrief.json"
```

The CLI prints a private loopback URL and opens your default browser. Add `--no-open` to print the URL without launching a browser. Keep the terminal running and press Ctrl+C to stop the server. Anyone who has the URL on this machine can use the selected mode.

## Read a plan

Press **/** to search work items, including their nested criteria. Select a dependency to follow it. The dependency map shows blocking links between top-level items. Expand **Relationships** for every link, including nested and custom relationships. The plan overview contains document information, references and revision history. Expand the sections beside each work item for dates, participants and verification details.

## Save changes

**View** disables editing and rejects writes. In **Edit**, make changes in context or edit the document source. Apply changes to the draft and choose **Review & save** to see the diff. **Save to file** replaces the selected file after validation and a revision check. Saving a changed file formats it as two-space UTF-8 JSON. The editor preserves unknown fields and does not increment revisions automatically.

If the file changed elsewhere, export the draft and reconcile the two copies. **Open file** loads a separate browser copy and disconnects saving to the original path. Use **Export copy** to download it. The dashboard's **Edit a copy** also uses export only. It reads the saved plan without live progress overrides.

## Compatibility

The viewer supports JSON plans with xBRIEFInfo or vBRIEFInfo. It uses the [0.6–0.8 core definitions](https://github.com/deftai/xBRIEF/tree/56824ed4da99b4f6817e21809d998bf463163519/schemas) and checks older 0.5 plans with 0.6 compatibility rules. It preserves legacy references and child lists. Check **Plan overview → Document** for compatibility notes. Format conversion, other encodings and profile-specific validation are outside this package. The reader rejects unknown versions, ambiguous child lists, unsafe numbers, duplicate item IDs, missing edge endpoints and cycles. It never fetches references or runs commands in a plan.

## Develop from this repository

Install the repository's dependencies first. From the repository root, run the following commands.

```sh
npm --prefix packages/xbrief run build
node packages/xbrief/bin/xbrief.mjs view docs/design/mockups/xbrief/source/all.xbrief.json
npm --prefix packages/xbrief test
node packages/xbrief/test/smoke.mjs
```

The build uses Bun to bundle the dashboard's shared document components, DAG renderer, fonts and icons. The smoke test uses Playwright Chromium and an offline install of the packed tarball. It exercises both commands with the archived browser plan.

To list the field paths exercised by the model tests, run `XBRIEF_COVERAGE=1 npm --prefix packages/xbrief test`. The tab-separated rows give the schema version, populated fixture path, viewer section, control type, required status and enum or pattern. These tests use the editor's field helpers. The browser smoke test covers representative workflows.
