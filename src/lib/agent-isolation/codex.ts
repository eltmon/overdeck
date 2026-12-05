/**
 * The Codex home permission settings for a launch, from `codex.permissionMode`.
 *
 * PAN-5754 D-13: an isolated launch never runs `danger-full-access`; `full-access`
 * becomes `workspace` (workspace-write). Its reads of the operator secret set stay
 * possible: checkpoint CP-5 found no Codex sandbox setting that denies reads of given
 * paths (codex-cli 0.173 offers only named permission profiles and extra readable
 * roots), so Codex is isolation class `write-sandbox`.
 */
export type CodexPermissionMode = 'read-only' | 'workspace' | 'auto-review' | 'full-access';

export interface CodexLaunchPermissions {
  approvalPolicy: 'never' | 'on-request';
  sandboxMode: 'danger-full-access' | 'read-only' | 'workspace-write';
  approvalsReviewer: 'auto_review' | undefined;
}

export function codexLaunchPermissions(configured: CodexPermissionMode | undefined, isolated: boolean): CodexLaunchPermissions {
  const requested = configured ?? 'workspace';
  const mode = isolated && requested === 'full-access' ? 'workspace' : requested;
  return {
    approvalPolicy: mode === 'full-access' ? 'never' : 'on-request',
    sandboxMode: mode === 'full-access' ? 'danger-full-access' : mode === 'read-only' ? 'read-only' : 'workspace-write',
    approvalsReviewer: mode === 'auto-review' ? 'auto_review' : undefined,
  };
}
