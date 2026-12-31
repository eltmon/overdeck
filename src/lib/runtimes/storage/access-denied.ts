/** Whether a file system call failed for want of permission. Leaf module: imports nothing. */
export function isAccessDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

/** A `catch` handler: gives `fallback`, and reports `path` when permission was missing. */
export function reportDenied<T>(path: string, fallback: T, onDenied?: (path: string) => void): (error: unknown) => T {
  return (error) => {
    if (isAccessDenied(error)) onDenied?.(path);
    return fallback;
  };
}
