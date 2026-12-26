# @overdeck/xbrief

Open a local xBRIEF plan in your browser with Node.js 22 or later. The viewer runs without an Overdeck installation, project, tracker or account.

```sh
npx @overdeck/xbrief view "./Browser plan.xbrief.json"
npx @overdeck/xbrief edit "./Browser plan.xbrief.json"
```

The CLI prints a private loopback URL and opens your default browser. Add `--no-open` to print the URL without launching a browser. Keep the terminal running and press Ctrl+C to stop the server. Anyone who has the URL on this machine can use the selected mode.

The server serves the chosen file and its own page, on `127.0.0.1` only, and refuses any other host name. The page contacts no other address. Text in a plan is never run, fetched or rendered as HTML.

## Read a plan

Press **/** to search work items, including their nested criteria. Select a dependency to follow it. The dependency map shows blocking links between top-level items. Expand **Relationships** for every link, including nested and custom relationships. The plan overview contains document information, references and revision history. Expand the sections beside each work item for dates, participants and verification details.

The map runs from top to bottom and wraps to the width of the page. The two arrows above it change between **Top to bottom** and **Left to right**. **Fit** shows the whole map when its text stays readable, and the percentages show it larger or smaller. The page address changes each time you run the command, so the chosen direction is forgotten when the command runs again.

The page follows your system's light or dark setting, also when it changes while the page is open.

## Save changes

**View** disables editing and rejects writes. In **Edit**, make changes in context or edit the document source. Apply changes to the draft and choose **Review & save** to see the diff. **Save to file** replaces the selected file after validation and a revision check. Saving a changed file formats it as two-space UTF-8 JSON. The editor preserves unknown fields and does not increment revisions automatically.

Renaming or removing a work item breaks the relationships that name it. The editor lists them, and **Update links** repairs them. **Find a field** in an edit dialog searches field names and values.

If the file changed elsewhere, the save is refused. Export the draft, reload the page to load the new file, and reconcile the two copies. **Open file** loads a separate browser copy and disconnects saving to the original path. Use **Export copy** to download it. The dashboard's **Edit a copy** also uses export only. It reads the saved plan without live progress overrides.

## Compatibility

The viewer supports JSON plans with xBRIEFInfo or vBRIEFInfo. It uses the [0.6–0.8 core definitions](https://github.com/deftai/xBRIEF/tree/56824ed4da99b4f6817e21809d998bf463163519/schemas) and checks older 0.5 plans with 0.6 compatibility rules. It preserves legacy references and child lists. Check **Plan overview → Document** for compatibility notes. Format conversion, other encodings and profile-specific validation are outside this package. A plan with an unknown version opens read-only. When an item's `items` and `subItems` lists differ, the viewer shows `items`, says so and keeps both. The reader rejects numbers that JavaScript cannot represent exactly, a key repeated in one object, duplicate item IDs, missing edge endpoints and cycles. It never fetches references or runs commands in a plan.

## Develop from this repository

Install the repository's dependencies first. From the repository root, run the following commands.

```sh
npm --prefix packages/xbrief run build
node packages/xbrief/bin/xbrief.mjs view docs/design/mockups/xbrief/source/all.xbrief.json
npm --prefix packages/xbrief test
node packages/xbrief/test/smoke.mjs
```

The build uses Bun to bundle the dashboard's shared document components, DAG renderer, fonts and icons. The smoke test uses Playwright Chromium and an offline install of the packed tarball in a temporary folder. It exercises both commands with a real plan. `npm --prefix packages/xbrief run build:publish` also checks the tarball's size and files, and runs both commands from it without a browser.

[COVERAGE.tsv](https://github.com/eltmon/overdeck/blob/main/packages/xbrief/COVERAGE.tsv) lists where each field of the schemas is shown and edited. Its test edits, saves and reopens every row, and fails when a field has no section. After an intended change, rewrite the table from the repository root:

```sh
XBRIEF_COVERAGE=write npx vitest run tests/unit/xbrief/coverage.test.ts
```

Releases publish this package with the others. See [Publishing to npm](https://github.com/eltmon/overdeck/blob/main/docs/RELEASING.md#publishing-to-npm).
