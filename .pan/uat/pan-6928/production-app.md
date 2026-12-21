# PAN-6928 production Atlassian app (WI-5)

Registered 2026-12-21 (finished 13:50 UTC) in developer.atlassian.com, in Chrome, signed in as Person A (`<person-a>`, the operator). Person A ticked the developer-terms box and pressed Create; the agent set everything else. No page that shows the client secret was viewed or captured.

## App

| Field | Value |
| --- | --- |
| Name | Overdeck |
| Type | OAuth 2.0 integration, authorization type OAuth 2.0 (3LO) |
| App id | `8a77c397-316f-49fe-a3ae-cb2a36c911fa` (the console's app id, not the client id and not a secret) |
| Access type (consent setting) | **Resource-level**: "Restricts access to the specific site the user selects during authorization." The other choice, Account-level, was not chosen. |
| Refresh tokens | The create page states that new OAuth 2.0 integrations must use rotating refresh tokens. |
| Distribution status | **Not sharing** ("The distribution link is disabled. Only you and your app's contributors can install this app.") |

## Permissions (Jira API, classic scopes)

Exactly three scopes, as the save dialog confirmed ("add 3 new scopes and remove 0 scopes"):

- `read:jira-work`
- `write:jira-work`
- `read:jira-user`

No admin scope (`manage:jira-project`, `manage:jira-configuration`), no webhook scope (`manage:jira-webhook`), no data-provider scope, no Jira Service Management scope and no granular scopes. `offline_access` is not a console scope; the sign-in link asks for it.

## Authorization

Callback URLs: exactly one, `https://connect.overdeck.ai/i/jira/callback`.

## Distribution (sharing) page: fields, recorded without saving (D-17)

The Edit form says "To enable sharing, provide the required vendor and security details below." It was opened and closed with Cancel; the status stayed Not sharing.

| Field | Marked required | What Overdeck can enter | Status |
| --- | --- | --- | --- |
| Distribution status | choice | "Sharing with anyone" (the external-account case needs it). The form also offers "Sharing within organization" and "Not sharing". | Can fill |
| Vendor name | no asterisk | Overdeck (the form offers "Use your own name") | Can fill |
| Privacy policy | no asterisk | none: every overdeck.ai privacy URL answers 404 | **Missing**, filed [eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18) |
| Terms of service | no asterisk | none: `/terms`, `/terms-of-service`, `/legal/terms`, `/tos` answer 404 | **Missing**, added to [eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18) |
| Customer support contact | no asterisk | `https://overdeck.ai/support` (answers 200) | Can fill |
| Does your app store personal data? | **yes (asterisk)** | **Yes**: the Worker stores each install's Atlassian account id and display name. The form's hint: select Yes when storing personal data tied to an account id, or caching data longer than 24 hours. | Truthful answer is Yes; Atlassian then requires personal-data reporting, filed [PAN-6978](https://github.com/eltmon/overdeck/issues/6978) |

## Review page

The app's console has no review page or review action. Its sections are Overview, Distribution, Permissions, Contributors, Authorization and Settings. Item `submit-review` records this.

## Not done here

- Sharing stays off until the privacy page exists and the personal-data decision of [PAN-6978](https://github.com/eltmon/overdeck/issues/6978) is made (operator plan "Deploy now, Jira on later").
- The client id and secret are read later, into secret files, by item `worker-secrets`.
