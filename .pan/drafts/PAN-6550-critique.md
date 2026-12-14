plan-digest: d1eaa01f3080b8e3281df953f99b72859a740c5a80ac56e95083c6b5e9ed4aba

## footnote: source-file count is off by two

The PRD says the scan compiles 1,689 files at `4d65b257f`. Applying `isFrontendSourceFile` from `src/dashboard/frontend/scripts/reactCompilerCoverage.ts`, lines 54–65, to that commit's frontend source tree yields 1,687 eligible files (`git ls-tree -r --name-only 4d65b257f src/dashboard/frontend/src` plus the same filters). A direct read-only walk of the current tree also yields 1,687 eligible files and 10,343,339 bytes. Change the exact count in the PRD to 1,687, or use “about 1,700” throughout. The proposed timeout and test behavior do not change.
