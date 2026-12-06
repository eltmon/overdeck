plan-digest: 912bd4743cb6a02d84cb7a72bd7d8ea058d192d70ff4b3ba3056e910efae2fc2

## blocks-the-design: Key matching tests also match names

The PRD's WI-1 test uses key `ov-cli`, name `Overdeck`, and filter `OV` (`.pan/drafts/PAN-6126.md`, lines 298-300). WI-2 uses `project('Alpha')`, whose helper sets key `alpha`, with filter `alp` (PRD lines 328-329; `src/dashboard/frontend/src/components/frame/__tests__/ProjectSwitcher.test.tsx`, lines 18-24). Both filters match the display name. The current switcher filters only `p.name` (`src/dashboard/frontend/src/components/frame/ProjectSwitcher.tsx`, lines 131-132), so it would pass both proposed tests without implementing FR-4's key matching. Use at least one fixture whose name excludes the searched key fragment, such as key `alpha-repo`, name `Zeta`, filter `alpha`, and assert that row appears and Enter picks it.

## blocks-the-design: Empty menus pass the screenshot spec

WI-5 says to assert that *every* status text matches a pattern and *every* Home project row contains a mark (`.pan/drafts/PAN-6126.md`, lines 425-434), but it requires no project row. With zero registered projects, both universal assertions pass vacuously; Home renders no project rows and the switcher renders its `No projects` line (`src/dashboard/frontend/src/components/home/HomeComposerProjectChip.tsx`, lines 136-156; `src/dashboard/frontend/src/components/frame/ProjectSwitcher.tsx`, lines 212-214). AC-1 could then accept screenshots without the colored project rows it requires. Seed a registered project through Playwright routes, or assert a positive count of registered project rows and status words before taking either screenshot.

## sharpens-framing: The browser spec is outside CI's Playwright list

WI-5 creates `tests/pan-6126-project-picker.spec.ts` and runs it manually (`.pan/drafts/PAN-6126.md`, lines 422-447). CI invokes `npm run test:playwright` (`.github/workflows/ci.yml`, lines 543-546), but that script names an explicit list of specs that does not include the new one (`src/dashboard/frontend/package.json`, line 16). Add the new spec to the script, or state explicitly that it is a one-time UAT capture rather than a continuing regression check.

## sharpens-framing: Filter visibility can differ between menus

D-3 keeps only registered projects in Home, while the switcher uses the whole deck list (`.pan/drafts/PAN-6126.md`, lines 115-125). `fetchProjects()` retains issue-only groups when no registered project has their display name (`src/dashboard/frontend/src/components/CommandDeck/projectsData.ts`, lines 264-277). The proposed shared list tests its own `projects.length > 8`, so eight registered projects plus one issue-only group show a filter in the switcher but none in Home. Specify that FR-4 means the same rule applied to each menu's visible population, or make the threshold depend on a common registered-project count if identical filter visibility is required.
