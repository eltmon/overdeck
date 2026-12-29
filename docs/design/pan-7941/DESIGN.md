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

Use bundled Geist with system fallbacks for body copy. Use the existing mono face only for code. Phone titles are 28/34 semibold, headings 17/23, rows and bodies 16/23 and metadata 13/19. Use relative units, wrap, preserve system scaling, and expand each control to 48×48 logical pixels. Use 16–20 px edge insets, an 8 px spacing unit and 12 px between related targets. Keep a 16 px radius on grouped lists, 12 px on buttons. Let platform safe areas add to padding. A row can grow vertically. Only code, terminal and an explicit preview viewport may scroll sideways.

| Role | Light reference | Dark reference |
| --- | --- | --- |
| Canvas / grouped list | #FAFAFA / #FFFFFF | #13141A / #1D1E28 |
| Primary / secondary text | #1C1C26 / #656572 | #F6F5FC / #B0B1C2 |
| Accent ink | #5043CF | #B5ACFF |
| Filled action | #5143D4 with white | #5143D4 with white |
| Running / waiting | #1161B2 / #925309 | #82BCFF / #FFBD6A |
| Completed / failed | #137049 / #B5323E | #71D7AD / #FF909F |

Map these targets to semantic phone tokens. Keep System, Light and Dark and current theme scopes. Only the mark uses brand geometry. Use existing Lucide icons with visible text or accessible labels. Give every state a word. Preserve 4.5:1 text contrast and 3:1 focus and control boundaries. Keep reduced motion static. Use native focus order, announce progress changes once and restore focus after dismissal.

## Data and interaction contracts

- **Navigation** — Pass machine ID, project key and the relevant thread, issue, provider and revision separately. Scope all caches, pending mutations and draft references by account and owner. Clear sensitive state on sign-out or removal. Do not forward a phone request through another machine.
- **Attention** — Use the owner feed independently of Needs you. Keep text, files, search indexing, analytics and accessibility announcements for unapproved content inside the owner's review screen. Counts never come from a union of the feeds. A changed revision invalidates the old action. Show full text and file state before confirmation.
- **Chat** — Every list row shows model and harness, state, project, machine and age. A missing value reads “Unknown”. A selected thread shows its scoped actions. Changes and the agent's latest question are visible without finding an overflow menu. Keep a typed draft on failure.
- **Connectivity** — Show skeletons before first data, a timestamp on stale content, an explicit reason for read-only mode and one recovery action. Disable unsafe mutations while stale. Give an empty list a next step. Never call loading or an unavailable feed “All caught up”.
- **Mutation** — Capture an intent once, lock while sending, then reconcile an uncertain acknowledgement before retry. Confirm consequential operations with machine and target in view. No real names, commands, approvals or credentials in diagnostics. Never weaken server checks to make a mock button work.
- **Touch** — There is an accessible button alternative to swiping, dragging or long press. Keep the return route and selection when opening a sheet, code view, preview or terminal. Test native Back before allowing it to close the app.

## Integration ownership

The navigation issue owns route parsing, the four tabs, action placement and machine context. Add destinations in their feature modules and wire them through that contract. The thread issue owns the compact timeline and action menu. The composer issue owns the input and queue. The Files issue owns line selection. Review owns external submission. The notification issue consumes the existing native approval handoff. When two branches modify a shared entry file, merge the prerequisite first and integrate the later change against it. Do not raise package versions or introduce a new feature toggle.
