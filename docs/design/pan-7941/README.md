# Overdeck mobile · Review the design

[Master issue](https://github.com/eltmon/overdeck/issues/7941) · [Master PRD](../../../.pan/drafts/pan-7941.md) · [Design rules](DESIGN.md) · [Parity matrix](PARITY.md) · [Product assumptions](PRODUCT.md)

**Download [index.html](index.html) and open it in a browser.** The fonts and icons are embedded. No server, sign-in, agent or real data is involved. The desktop controls and phone screen selector are for the review. Use Reset demo to clear the sample session. Screen names in the table are URL fragments, not production routes.

![Overview of the interactive phone walkthrough](screens/demo.png)

## Try a theme

Open Settings → Appearance or use the desktop theme selector. Select System, Light or Dark independently. Turn on Match computer and switch between Studio Mac (Blueprint) and Linux workstation (Kiln). Use the older-computer demo for local fallback. Selecting a tile turns off matching. The prototype remembers appearance in local browser storage when available. Reset demo clears the choice.

[Theme gallery](THEMES.md) · [Picker preview](screens/picker-desktop.png)

## Seven paths to try

1. Home → Needs you → Retry once. Go back and check the two counts independently.
2. Home → To approve → Mira → Simulate a newer revision → Read latest message → Approve with 1 file. Check the history. Also try Edit first, decline and the file preview.
3. Chats → Fix the pairing timeout → Conversation actions → Files → Review changes → Comment on line 39 → Submit review comment.
4. Home → New conversation → Agent and model → Opus. Enter a prompt, start and use the plus menu to attach a sample photo.
5. Tools → Terminal → Review paste → Paste without Enter. No command runs.
6. Projects → Pipeline and issues → Pairing timeout → Checks.
7. Settings → Notifications and widgets → Activity and widgets → Open Needs you.

Try Launch, Connection lost and All caught up through the selector. Compare light, dark and larger text. The manual launch controls make the waiting and recovery designs inspectable. They do not appear in production. Some peripheral actions display feedback only. Sample code, identities, projects, costs, controls and model choices illustrate UI states. The requirements in the PRDs govern real actions.

## Gallery

<img alt="launch" width="210" src="screens/launch.png"> <img alt="home" width="210" src="screens/home.png"> <img alt="threads" width="210" src="screens/threads.png">

<img alt="needs" width="210" src="screens/needs.png"> <img alt="approve" width="210" src="screens/approve.png"> <img alt="entry" width="210" src="screens/entry.png">

<img alt="new" width="210" src="screens/new.png"> <img alt="chat" width="210" src="screens/chat.png"> <img alt="attach" width="210" src="screens/attach.png">

<img alt="changes" width="210" src="screens/changes.png"> <img alt="git" width="210" src="screens/git.png"> <img alt="pr" width="210" src="screens/pr.png">

<img alt="terminal" width="210" src="screens/terminal.png"> <img alt="preview" width="210" src="screens/preview.png"> <img alt="agents" width="210" src="screens/agents.png">

<img alt="projects" width="210" src="screens/projects.png"> <img alt="run" width="210" src="screens/run.png"> <img alt="schedule" width="210" src="screens/schedule.png">

<img alt="machines" width="210" src="screens/machines.png"> <img alt="offline" width="210" src="screens/offline.png"> <img alt="diagnostics" width="210" src="screens/diagnostics.png">

<img alt="settings" width="210" src="screens/settings.png"> <img alt="alerts" width="210" src="screens/alerts.png"> <img alt="widget" width="210" src="screens/widget.png">

## Appearance and compatibility

[PAN-7942](https://github.com/eltmon/overdeck/issues/7942) supplies the shared theme tokens for every phone component. Colors, fonts and corner radii come from the common theme system. Test all eight themes in both modes and require at least 4.5:1 for enabled button text. [PAN-7975](https://github.com/eltmon/overdeck/issues/7975) then adds Settings → Appearance → Overdeck theme, optional Match computer, native bar contrast and offline restoration. [Compare all 16 previews](https://github.com/eltmon/overdeck/blob/feature/pan-7941/docs/design/pan-7941/THEMES.md). New catalog entries join the phone matrix automatically.

Test every new contract with the previous installed app against the new host, the new app against an older host, and current versions together. Preserve absent fields and reject unsafe writes explicitly. Show server errors as returned. [PAN-7946](https://github.com/eltmon/overdeck/issues/7946) must show the file manifest, send `withFiles: true` for the displayed ready files and never automatically retry an old client's rejection. Coordinate with [PAN-7966](https://github.com/eltmon/overdeck/issues/7966).

## Proposed experience

Open on **Home** with a machine selector, separate Needs you and To approve entrances, recent chats and New conversation. Resume the last safe screen on warm return. Explicit links always win. Keep four stable tabs, Home, Chats, Projects and Tools. Put a task's files, changes, terminal, browser and reviews within two taps from its chat or project.

The first frame uses the existing ring, hub and satellite. The animation never delays a usable screen. The UI uses readable lists, named states, a keyboard-safe composer and the same model and harness details on each thread.

## Issue and brief index

Each title opens its PRD. Dependencies are prerequisites to integrate, not a release order. Open the HTML file and use the screen selector or the indicated fragment. The last row is operational and has no new user interface.

| Issue | Implementation brief | Requires | Screens |
| --- | --- | --- | --- |
| [PAN-7942](https://github.com/eltmon/overdeck/issues/7942) | [Phone design system for light, dark, large text and one-handed controls](https://github.com/eltmon/overdeck/blob/feature/pan-7942/.pan/drafts/pan-7942.md) | Independent | `#home`, `#settings`, `#empty` |
| [PAN-7975](https://github.com/eltmon/overdeck/issues/7975) | [Choose any Overdeck theme or match the computer](https://github.com/eltmon/overdeck/blob/feature/pan-7975/.pan/drafts/pan-7975.md) | [PAN-7942](https://github.com/eltmon/overdeck/issues/7942) | `#appearance`, `#settings`, `#machines` |
| [PAN-7943](https://github.com/eltmon/overdeck/issues/7943) | [Carry the Overdeck logo from native launch to the first usable screen](https://github.com/eltmon/overdeck/blob/feature/pan-7943/.pan/drafts/pan-7943.md) | [PAN-7942](https://github.com/eltmon/overdeck/issues/7942) | `#launch`, `#offline`, `#signin` |
| [PAN-7944](https://github.com/eltmon/overdeck/issues/7944) | [Sign in, pair, switch machines and recover a dropped connection](https://github.com/eltmon/overdeck/blob/feature/pan-7944/.pan/drafts/pan-7944.md) | [PAN-7943](https://github.com/eltmon/overdeck/issues/7943), [PAN-6335](https://github.com/eltmon/overdeck/issues/6335) | `#signin`, `#pair`, `#machines`, `#offline` |
| [PAN-7945](https://github.com/eltmon/overdeck/issues/7945) | [Make Home, conversations, projects and tools reachable with one hand](https://github.com/eltmon/overdeck/blob/feature/pan-7945/.pan/drafts/pan-7945.md) | [PAN-7942](https://github.com/eltmon/overdeck/issues/7942) | `#home`, `#projects`, `#tools`, `#empty` |
| [PAN-7946](https://github.com/eltmon/overdeck/issues/7946) | [Answer agents and review incoming chat messages in separate lists](https://github.com/eltmon/overdeck/blob/feature/pan-7946/.pan/drafts/pan-7946.md) | [PAN-7945](https://github.com/eltmon/overdeck/issues/7945) | `#needs`, `#approve`, `#entry`, `#changed`, `#older`, `#decided` |
| [PAN-7947](https://github.com/eltmon/overdeck/issues/7947) | [Find, pin, snooze and resume conversations across paired machines](https://github.com/eltmon/overdeck/blob/feature/pan-7947/.pan/drafts/pan-7947.md) | [PAN-7944](https://github.com/eltmon/overdeck/issues/7944), [PAN-7945](https://github.com/eltmon/overdeck/issues/7945) | `#threads`, `#search`, `#archive`, `#machines` |
| [PAN-7948](https://github.com/eltmon/overdeck/issues/7948) | [Start a task with the right project, workspace, agent and model](https://github.com/eltmon/overdeck/blob/feature/pan-7948/.pan/drafts/pan-7948.md) | [PAN-7947](https://github.com/eltmon/overdeck/issues/7947) | `#new`, `#model`, `#projects` |
| [PAN-7949](https://github.com/eltmon/overdeck/issues/7949) | [Compose with files, voice, mentions and durable drafts](https://github.com/eltmon/overdeck/blob/feature/pan-7949/.pan/drafts/pan-7949.md) | [PAN-7948](https://github.com/eltmon/overdeck/issues/7948) | `#chat`, `#attach`, `#voice`, `#queue` |
| [PAN-7950](https://github.com/eltmon/overdeck/issues/7950) | [Read long turns, steer work and follow agent handoffs](https://github.com/eltmon/overdeck/blob/feature/pan-7950/.pan/drafts/pan-7950.md) | [PAN-7945](https://github.com/eltmon/overdeck/issues/7945) | `#chat`, `#turn`, `#agents`, `#handoff` |
| [PAN-7951](https://github.com/eltmon/overdeck/issues/7951) | [Browse project files and review line-by-line changes](https://github.com/eltmon/overdeck/blob/feature/pan-7951/.pan/drafts/pan-7951.md) | [PAN-7950](https://github.com/eltmon/overdeck/issues/7950) | `#files`, `#file`, `#changes`, `#review` |
| [PAN-7952](https://github.com/eltmon/overdeck/issues/7952) | [Inspect branches, commit selected work and open pull requests](https://github.com/eltmon/overdeck/blob/feature/pan-7952/.pan/drafts/pan-7952.md) | [PAN-7951](https://github.com/eltmon/overdeck/issues/7951) | `#git`, `#commit`, `#changes` |
| [PAN-7953](https://github.com/eltmon/overdeck/issues/7953) | [Read checks, discuss changes and submit pull request reviews](https://github.com/eltmon/overdeck/blob/feature/pan-7953/.pan/drafts/pan-7953.md) | [PAN-7951](https://github.com/eltmon/overdeck/issues/7951) | `#pulls`, `#pr`, `#review` |
| [PAN-7954](https://github.com/eltmon/overdeck/issues/7954) | [Manage issues, pipeline progress and workflow runs from Projects](https://github.com/eltmon/overdeck/blob/feature/pan-7954/.pan/drafts/pan-7954.md) | [PAN-7945](https://github.com/eltmon/overdeck/issues/7945) | `#projects`, `#pipeline`, `#issue`, `#edit`, `#run` |
| [PAN-7955](https://github.com/eltmon/overdeck/issues/7955) | [Work with a scoped terminal and on-screen control keys](https://github.com/eltmon/overdeck/blob/feature/pan-7955/.pan/drafts/pan-7955.md) | [PAN-7950](https://github.com/eltmon/overdeck/issues/7950) | `#terminal`, `#paste` |
| [PAN-7956](https://github.com/eltmon/overdeck/issues/7956) | [Preview a running app and return to the same conversation](https://github.com/eltmon/overdeck/blob/feature/pan-7956/.pan/drafts/pan-7956.md) | [PAN-7950](https://github.com/eltmon/overdeck/issues/7950) | `#browser`, `#preview`, `#device` |
| [PAN-7957](https://github.com/eltmon/overdeck/issues/7957) | [Schedule follow-ups and manage sharing from a conversation](https://github.com/eltmon/overdeck/blob/feature/pan-7957/.pan/drafts/pan-7957.md) | [PAN-7950](https://github.com/eltmon/overdeck/issues/7950) | `#schedule`, `#share`, `#guest` |
| [PAN-7958](https://github.com/eltmon/overdeck/issues/7958) | [Follow progress with notifications, widgets and live updates](https://github.com/eltmon/overdeck/blob/feature/pan-7958/.pan/drafts/pan-7958.md) | [PAN-7944](https://github.com/eltmon/overdeck/issues/7944), [PAN-7946](https://github.com/eltmon/overdeck/issues/7946) | `#alerts`, `#widget`, `#entry` |
| [PAN-7959](https://github.com/eltmon/overdeck/issues/7959) | [See usage, manage preferences and diagnose a slow phone](https://github.com/eltmon/overdeck/blob/feature/pan-7959/.pan/drafts/pan-7959.md) | [PAN-7945](https://github.com/eltmon/overdeck/issues/7945), [PAN-7975](https://github.com/eltmon/overdeck/issues/7975) | `#settings`, `#usage`, `#access`, `#diagnostics` |
| [PAN-7960](https://github.com/eltmon/overdeck/issues/7960) | [Prove mobile parity, accessibility and reliability on iOS and Android](https://github.com/eltmon/overdeck/blob/feature/pan-7960/.pan/drafts/pan-7960.md) | [PAN-7949](https://github.com/eltmon/overdeck/issues/7949), [PAN-7952](https://github.com/eltmon/overdeck/issues/7952), [PAN-7953](https://github.com/eltmon/overdeck/issues/7953), [PAN-7954](https://github.com/eltmon/overdeck/issues/7954), [PAN-7955](https://github.com/eltmon/overdeck/issues/7955), [PAN-7956](https://github.com/eltmon/overdeck/issues/7956), [PAN-7957](https://github.com/eltmon/overdeck/issues/7957), [PAN-7958](https://github.com/eltmon/overdeck/issues/7958), [PAN-7959](https://github.com/eltmon/overdeck/issues/7959), [PAN-6335](https://github.com/eltmon/overdeck/issues/6335), [PAN-7887](https://github.com/eltmon/overdeck/issues/7887), [PAN-7961](https://github.com/eltmon/overdeck/issues/7961), [PAN-7975](https://github.com/eltmon/overdeck/issues/7975) | `#home`, `#offline`, `#changed`, `#empty` |
| [PAN-7961](https://github.com/eltmon/overdeck/issues/7961) | [Record the owner’s iOS export decision and verify build visibility](https://github.com/eltmon/overdeck/blob/feature/pan-7961/.pan/drafts/pan-7961.md) | Independent | `#diagnostics` |
