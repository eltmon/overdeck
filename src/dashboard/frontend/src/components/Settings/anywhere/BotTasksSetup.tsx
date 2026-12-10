/**
 * PAN-6366: the Overdeck tasks setup for a bot that signs in with OAuth in a chat app (Grok Bot,
 * ChatGPT, Claude, Other MCP app). It shows the task instructions to paste into the app's custom
 * instructions, the access level tasks need, and either the schedule prompt or the note that no
 * schedule prompt is offered yet. Used by HostedAppSetup and ConnectBotOutput (Connect a bot) and
 * by BotRow's address panel (Bots page). It renders nothing for any other platform: the xAI API
 * is a script, and connector bots never see the bot task tools.
 *
 * D-1: BOT_TASK_SCHEDULES ships empty, so every app shows BOT_TASK_SCHEDULE_UNVERIFIED until the
 * lead conversation adds a live-verified entry. `schedules` is injectable for tests.
 */
import {
  BOT_PLATFORMS,
  BOT_TASKS_INSTRUCTIONS,
  BOT_TASKS_LEVEL_NOTE,
  BOT_TASK_PLATFORMS,
  BOT_TASK_SCHEDULE_UNVERIFIED,
  botTaskSchedule,
  type BotPlatform,
  type BotTaskSchedule,
} from './botSnippets';
import { CopyField } from './McpUrlDialog';

interface BotTasksSetupProps {
  platform: BotPlatform;
  schedules?: Partial<Record<BotPlatform, BotTaskSchedule>>;
}

export function BotTasksSetup({ platform, schedules }: BotTasksSetupProps) {
  if (!BOT_TASK_PLATFORMS.includes(platform)) return null;
  const appName =
    platform === 'other-mcp' ? 'your app' : (BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? 'your app');
  const schedule = botTaskSchedule(platform, schedules);
  return (
    <div data-testid="bot-tasks-setup" className="space-y-2">
      <p className="text-xs text-foreground">
        Overdeck tasks: paste this into {appName}'s custom instructions, or send it at the start of a chat, so it checks the tasks Overdeck sends it.
      </p>
      <CopyField label="Task instructions" value={BOT_TASKS_INSTRUCTIONS} multiline />
      <p className="text-xs text-muted-foreground">{BOT_TASKS_LEVEL_NOTE}</p>
      {schedule !== null ? (
        <>
          <p className="text-xs text-foreground">
            To have {appName} check on its own, create a scheduled task in {appName} with this prompt:
          </p>
          <CopyField label="Schedule prompt" value={schedule.prompt} />
          <p className="text-xs text-muted-foreground">{schedule.liveStatus}</p>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{BOT_TASK_SCHEDULE_UNVERIFIED}</p>
      )}
    </div>
  );
}
