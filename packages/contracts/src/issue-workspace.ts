/** PAN-6709 D5: GET /api/issues/:id/workspace — the issue's workspace registry row, or null. */
export interface IssueWorkspaceResponse {
  workspace: { id: string; name: string; isGitRepository: boolean } | null
}
