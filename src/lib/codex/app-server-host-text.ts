/** Text helpers of the Codex app-server host's pane: rendering values and reading approval shortcuts. */
export function formatPaneValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function stripControl(value: string): string {
  return value
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function isApprovalShortcut(value: string): boolean {
  return /^(?:y|yes|1|n|no|0)$/i.test(value);
}

export function approvalDecision(value: string): string {
  return /^(?:y|yes|1)$/i.test(value) ? 'accept' : 'reject';
}
