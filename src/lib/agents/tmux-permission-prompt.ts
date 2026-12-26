/**
 * PAN-7057: is a permission prompt on this tmux session's screen? The PTY
 * supervisor types a message's characters straight into the terminal, and a
 * digit there picks a row of the prompt. An unreadable screen is no evidence.
 */
import { capturePane } from '../tmux.js';
import { parsePermissionPrompt } from './permission-prompt.js';

const PANE_LINES = 90;

export async function tmuxPermissionPromptOnScreen(sessionName: string): Promise<boolean> {
  try {
    return parsePermissionPrompt(await capturePane(sessionName, PANE_LINES)) !== null;
  } catch {
    return false;
  }
}
