# Parts not tried with the real service (PAN-7673)

The operator was asked once, in four parts, which of these may be tried. The question was open in Overdeck's "Needs you" list as `od-0cfbf5e9` from 2026-12-28T03:14:21Z. It had no answer at 2026-12-28T11:34Z. By the plan, a part without an answer counts as "no" for now. Nobody declined these parts.

## GitHub Issues

- Not tried. `pan github status` still lists "Issues (read and write)" and "Issue comment" as not granted at 11:34Z.
- No run started, so there is no event to send again. **Redeliver** was not available: it needs the App's settings page.
- The main dashboard's `config.yaml` and `projects.yaml` have 0 entries for `overdeck-github-check`. None was ever added.
- Kept for a later try: the private repository `eltmon/overdeck-github-check`, which holds only a README.
