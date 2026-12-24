# PAN-6928 Atlassian review (WI-12)

Checked 2026-12-21 at about 14:10 UTC in developer.atlassian.com, signed in as Person A, on the production app `Overdeck` (app id `8a77c397-316f-49fe-a3ae-cb2a36c911fa`).

## Result

**The console offers no review for this OAuth 2.0 (3LO) app.** Nothing was submitted, so there is no submission time and no review status.

## What the console shows instead

- The app's navigation has exactly these entries: "Overview", "Monitor", "Distribution", "Permissions", "Contributors" (marked "NEW"), "Authorization" and "Settings". None of them is a review, listing or submission page.
- The Overview page lists "App details" (App ID, Description "None", Rate Limit Tier "-"), "Distribution status: Not sharing", "API scopes: Jira Service Management API, Jira API", "Authorization type: OAuth 2.0 (3LO)" and "Access type: Resource-level". The "Jira Service Management API" entry is the API group shown on the Jira API page; the Jira API page reports "Scopes Used 3", all three in the Jira platform REST API (`read:jira-work`, `read:jira-user`, `write:jira-work`) and none in Service Management.
- The Distribution page names the only gate before others can install the app: "To share your OAuth 2.0 integration: Change distribution status to 'Sharing' and provide vendor and security details. Declare whether your integration stores personal data." Its fields are recorded in `production-app.md`.

## Route used

None was available. The closest equivalent, the sharing form (Distribution → Edit), stays unsaved until its fields can be filled truthfully:

- the privacy policy and terms of service URLs: [eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18)
- the personal-data declaration (Yes) and the reporting duty that comes with it: [PAN-6978](https://github.com/eltmon/overdeck/issues/6978)

## Consequence for the user docs

The consent screen's warning text could not be observed, because the external-account check was cancelled by the operator (decision `od-565911e2`: "don't test it just release it"). The docs therefore describe the review status as "no Atlassian review step exists for this kind of app" and do not quote a warning.
