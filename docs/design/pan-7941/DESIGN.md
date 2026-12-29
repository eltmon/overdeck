# Phone interface

## One-handed use

Land on Home after a cold start with a paired machine. A valid notification, share or sign-in callback wins. Warm resume restores the last safe screen. With no account, open Sign in. With an account and no pairing, open Machines. The navigation bar has four fixed positions. A badge never moves another tab.

| Destination | First view | One step deeper |
| --- | --- | --- |
| Home | Machine, separate decisions, three latest threads and New conversation | Open a question, an owner review or a chat directly |
| Chats | Recent and pinned conversations scoped to a machine | Search, archive, snooze, switch or start |
| Projects | Registered projects, issues, pull requests and workflow runs | Project tools and project conversations |
| Tools | Files, changes, terminal, browser, Git and reviews | Keep the current machine and project visible. Ask for a project if none is selected |

Use a short detail header and the platform Back gesture. Keep the composer above the keyboard. Hide bottom navigation in details, where Back returns to the saved parent and scroll. Preserve separate stacks per tab and paired machine. The demo's screen selector, simulated status bar, manual launch controls and sample credentials do not ship.

## Visual decisions

Keep the existing ring, central hub and lighter satellite. Use the ring on the OS launch surface, then align the WebView to the same center. Use a settled silhouette at time zero. Never hold a ready screen for the animation. Reserve a large mark for launch and sign-in. Keep dense reading surfaces free of watermarks.

Derive type, spacing, ink, surface, action, corner and elevation roles from shared theme tokens. The phone component layer must not hard-code colors, font families or radii. Use the shared display and body faces, even on sign-in, the keyboard toolbar and the first WebView frame. Retain 48 px targets with the denser Ledger scale. Preview tiles inherit their own theme scope.

Use relative type sizes and wrapping. Let controls grow vertically at 200% text. Only code, terminal and explicit preview content scroll horizontally. Keep accessible focus and the native safe areas. Require 4.5:1 button text contrast and 3:1 focus contrast on the actual rendered backgrounds. Measure native bar ink against the visible header, including dark headers in light mode. Keep reduced motion static.

See [all theme previews](THEMES.md). Match computer reads only the current computer’s theme identifier. The phone owns the mode and manual selection. Keep matched data isolated by account and pairing. When disconnected use a validated cached ID for that pairing. On an unsupported host fall back to the manual theme. A manual choice always turns off matching.

## Data and interaction contracts

- **Navigation** — Pass machine ID, project key and the relevant thread, issue, provider and revision separately. Scope all caches, pending mutations and draft references by account and owner. Clear sensitive state on sign-out or removal. Do not forward a phone request through another machine.
- **Attention** — Use the owner feed independently of Needs you. Keep text, files, search indexing, analytics and accessibility announcements for unapproved content inside the owner's review screen. Counts never come from a union of the feeds. A changed revision invalidates the old action. Show full text and file state before confirmation.
- **Chat** — Every list row shows model and harness, state, project, machine and age. A missing value reads “Unknown”. A selected thread shows its scoped actions. Changes and the agent's latest question are visible without finding an overflow menu. Keep a typed draft on failure.
- **Connectivity** — Show skeletons before first data, a timestamp on stale content, an explicit reason for read-only mode and one recovery action. Disable unsafe mutations while stale. Give an empty list a next step. Never call loading or an unavailable feed “All caught up”.
- **Mutation** — Capture an intent once, lock while sending, then reconcile an uncertain acknowledgement before retry. Confirm consequential operations with machine and target in view. No real names, commands, approvals or credentials in diagnostics. Never weaken server checks to make a mock button work.
- **Touch** — There is an accessible button alternative to swiping, dragging or long press. Keep the return route and selection when opening a sheet, code view, preview or terminal. Test native Back before allowing it to close the app.

## Integration ownership

The navigation issue owns route parsing, the four tabs, action placement and machine context. Add destinations in their feature modules and wire them through that contract. The thread issue owns the compact timeline and action menu. The composer issue owns the input and queue. The Files issue owns line selection. Review owns external submission. The notification issue consumes the existing native approval handoff. When two branches modify a shared entry file, merge the prerequisite first and integrate the later change against it. Do not raise package versions or introduce a new feature toggle.
