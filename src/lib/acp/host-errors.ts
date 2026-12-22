/** How the ACP host words an error for the pane, the transcript and the launch error file. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An ACP transport error's message names only the failed call; its `detail` says what to do. */
export function launchErrorMessage(error: unknown): string {
  const detail = error instanceof Error && "detail" in error ? error.detail : undefined;
  return typeof detail === "string" && detail ? `${errorMessage(error)} ${detail}` : errorMessage(error);
}

export function isAuthenticationFailure(error: unknown): boolean {
  const detail = error instanceof Error
    ? `${error.name} ${error.message} ${String(error.cause ?? "")}`
    : String(error);
  return /authenticat|credential|login required/i.test(detail);
}
