plan-digest: 6dfd790dc53483ee5e9a3b0783b97470c44b7e627bfc8a66cec57625ccaa3dcf

## blocks-the-design: Interleaved output can hide skipped downloads

The prototype in `.pan/drafts/PAN-7089.md`, lines 99–105, appends chunks from stdout and stderr to one string in arrival order. It then accepts exit 0 unless that string matches the anchored `SKIPPED_DOWNLOAD` expression (lines 90 and 123–129). The two pipes can deliver chunks independently. If stderr emits `warn: GET https://registry.npmjs.org/x/-/x.tgz - `, stdout emits `progress\n`, then stderr emits `403\n`, the collected string contains `- progress\n403` and the expression returns false. I ran the specified expression against that string; it returned false, while it returned true for the intact warning. The step can therefore pass with a known missing optional package, defeating FR-5. Keep each pipe's captured text separate for classification, then join their complete texts; preserve the existing live writes to the corresponding process streams. Add a test that splits the warning across stderr chunks with stdout between them.

## blocks-the-design: Guard misses direct installs with command options

WI-6 in `.pan/drafts/PAN-7089.md`, lines 235–239, promises to reject any direct `run:` install but specifies `/\bbun\s+(?:install|i|ci)\b|\bnpm\s+(?:ci|clean-install)\b/`. I ran that expression: it returns true for `npm ci` and `bun install --frozen-lockfile`, but false for the valid direct calls `npm --prefix integrations/openclaw ci` and `bun --cwd apps/desktop install --frozen-lockfile`. A future workflow can therefore bypass the contract gate while still making a single-attempt install. Extend the guard to recognize installer options before the install verb, and add both forms to the inline YAML fixtures.
