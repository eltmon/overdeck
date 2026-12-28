# Parts not tried with the real service (PAN-7673)

The operator was asked once, in four parts, which of these may be tried. The question was open in Overdeck's "Needs you" list as `od-0cfbf5e9` from 2026-12-28T03:14:21Z. It had no answer at 2026-12-28T11:34Z. By the plan, a part without an answer counts as "no" for now. Nobody declined these parts.

## GitHub Issues

- Not tried. `pan github status` still lists "Issues (read and write)" and "Issue comment" as not granted at 11:34Z.
- No run started, so there is no event to send again. **Redeliver** was not available: it needs the App's settings page.
- The main dashboard's `config.yaml` and `projects.yaml` have 0 entries for `overdeck-github-check`. None was ever added.
- Kept for a later try: the private repository `eltmon/overdeck-github-check`, which holds only a README.

## Jira Cloud

- Not tried. No site, project or API token was created, so there was no token to delete.
- The main dashboard has 0 triggers and 0 projects of a test site. Its Tracker Keys were not changed for this check.

## Rally

- Not tried. No Rally outside an employer or customer is known, and no key was asked for or used.
- Starts from Rally are no longer refused since PAN-6605. That is tested only with made-up answers.

## Shared queue, notes and mentions

- Not tried. No second account was added to overdeck.ai, and no project was shared.
- No access was given, so none had to end. Machine S was never created. Nothing listens on ports 3413 and 3414.
