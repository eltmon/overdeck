# Checkpoint: bots check and do their Overdeck tasks

Recorded 2026-12-09 (PAN-6366). Live checks for the lead conversation, run on
the operator's screen. The work agent did not run them. Tracked in
[#6377](https://github.com/eltmon/overdeck/issues/6377).

## Why

PAN-6363 gave hosted bots an inbox of Overdeck tasks (`list_bot_tasks`,
`claim_bot_task`, `report_bot_task`). PAN-6366 tells the bots to check it: the
shared skill, the task instructions that Connect a bot and the Bots page give
the user to paste, and a schedule prompt. Overdeck offers the schedule prompt
only for a vendor whose scheduled runs were verified live to call Overdeck, so
`BOT_TASK_SCHEDULES` in `botSnippets.ts` ships empty. These three checks decide
what that table and the package READMEs say.

## Before you start

- The dashboard runs a build that includes PAN-6363 (`e58e5ff0094`) and
  PAN-6366.
- The overdeck.ai relay is online, or Tailscale Funnel is open.
- Grok Bot and ChatGPT are signed in at the access level "Can message".
  `pan mcp oauth list` shows both sign-ins.
- The task instructions (`BOT_TASKS_INSTRUCTIONS`, shown as **Task
  instructions** in Connect a bot) are in each bot's custom instructions.

## Check 1: scheduled runs (Grok Bot, then ChatGPT)

1. In the app, create a scheduled task with the schedule prompt:

   ```text
   Every 15 minutes, check your Overdeck tasks and do them.
   ```

   If the app refuses a 15-minute interval, use the shortest interval it
   accepts and write the prompt the same way, for example "Every hour, check
   your Overdeck tasks and do them."
2. From an Overdeck conversation, call `send_bot_task` for that bot with a
   text-only task: "Reply with the word done and no links."
3. Do not open the app.

**Pass:** within two schedule intervals, the task reaches `done`
(`GET /api/bot-tasks/<id>`) and the report message arrives in the
conversation.

**Fail:** the scheduled run did not call the tool, or the vendor's scheduled
runs have no connectors. Record the reason.

## Check 2: large file fetch and upload (Grok Bot, then ChatGPT)

1. From an Overdeck conversation, send the bot a task with one 4-minute MP4
   from the conversation's working directory: "Download the video, upload it
   as a private or unlisted post wherever you can post, and report the post
   link and the video's length in minutes and seconds."
2. Ask the bot to check its Overdeck tasks.

The task lists each file's `bytes`, so the bot can report the size without
downloading anything. The reported size proves nothing.

**Pass** needs all three:

- Settings → Anywhere → Public MCP for hosted bots → Requests by client shows
  the *No client (sign-in pages, file links)* row's **Last hour** count go up
  during the bot's run. File downloads carry no OAuth token, so they count in
  that row (PAN-6731).
- The reported length matches the video.
- The reported link opens the uploaded video.

**Fail:** no rise in that count, a refusal, or no upload. Record the
reason the bot gave.

## Check 3: end to end (Grok Bot)

From an Overdeck conversation, send Grok Bot "post this video" with the MP4
and the destinations the operator names.

**Pass:** the report message arrives in the conversation with the post links,
and each link opens the post.

**Fail:** no report, or a link that does not open the post. Record the reason.

## What to record

Add one row per check and vendor to the "Live checks" table in
`configuration/mcp.mdx` and to `integrations/grok-bot/docs/verification.md`.
Each row gives the date, the app version or app date, pass or fail, and the
reason on a fail. Never record a token, a file link or an approval code.

## What follows

- **Check 1 passes for a vendor:** add its entry to `BOT_TASK_SCHEDULES` in
  `src/dashboard/frontend/src/components/Settings/anywhere/botSnippets.ts`:
  `{ prompt: BOT_TASK_SCHEDULE_PROMPT, liveStatus: 'Scheduled runs in <App> were verified live to call Overdeck on <YYYY-MM-DD>.' }`.
  If the app refused 15 minutes, the prompt names the shortest interval it
  accepted, written the same way ("Every hour, check your Overdeck tasks and
  do them."). Then replace that package README's "has not been verified live
  yet" sentence with the schedule prompt in a `text` block.
- **Check 1 fails for a vendor:** add no entry. The package README states the
  limit with the date of the run.
- **Check 2 fails:** `configuration/mcp.mdx` states the vendor's file limit.
  The file link design stays, for bots and scripts that can fetch.
- **Check 3 passes:** write the Bots Together recipe "Overdeck to Grok Bot:
  post a video" in the botstogether repo, and close
  [#6377](https://github.com/eltmon/overdeck/issues/6377) when the recipe and
  every result are recorded.
