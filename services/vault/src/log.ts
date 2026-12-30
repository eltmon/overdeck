/** The only logging of this Worker: the route pattern and the type of an error. Never a token, id, size or message. */
export function logFailure(route: string, error: unknown): void {
  console.error('vault-service: unhandled error', route, error instanceof Error ? error.name : typeof error);
}
