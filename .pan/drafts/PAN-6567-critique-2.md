plan-digest: 788db6d403e8982e38971af344775d8989061c3f806cc25fe8884e9dc4c38253

## sharpens-framing: legacy marker points to absent headers

PRD FR-4 and D-5 prescribe `// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup` for every non-CI spec and assert that each header explains its setup. The current script omits `tests/composer-commands.spec.ts` (`src/dashboard/frontend/package.json`, line 16), but that spec starts with an import (`src/dashboard/frontend/tests/composer-commands.spec.ts`, line 1) and has no header comment (`rg -n '^/\*\*|^//' src/dashboard/frontend/tests/composer-commands.spec.ts` returns no matches). The marker would send a maintainer to information that does not exist. Keep the uniform legacy reason, but remove the header reference from FR-4 and D-5, or give files without a setup header a truthful reason.

## footnote: lint does not enforce the stated read ban

PRD D-8, lines 91–95, says `scripts/lint-source-introspection.sh` flags any new test calling `readFile` or `readFileSync`. The scanner counts a call only when its arguments contain a quoted `.ts` or `.tsx` path (`scripts/lint-source-introspection.sh`, lines 38 and 68–70); `readFileSync(path.join(dir, name))` is outside that check. Keep the explicit no-read instruction, but describe the lint result as a partial check and make the acceptance criterion inspect the new test files directly if the blanket ban matters.
