/**
 * PAN-7396: tells "the network did not carry this request" from "the server answered no".
 *
 * Only the first kind says anything about the link, so only it opens a host's
 * breaker. The failures come from four places that spell them differently:
 * Node's `fetch` (a bare `fetch failed` with the reason in `cause`), Octokit
 * (status 500 with no `response`), and the `gh`, `glab` and `git` programs (text on stderr).
 */
const CODES = /^(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/;
const TEXT = /fetch failed|socket hang up|error connecting to|TLS handshake timeout|i\/o timeout|no such host|network is unreachable|no route to host|(?:connection|operation) (?:refused|reset|timed out)|could not resolve host|failed to connect to|temporary failure in name resolution|context deadline exceeded|unable to access '[^']*': (?:could not|failed|recv|ssl)/i;
/** The names of the errors that end a request at its time limit (`time-limit.ts`, `github-app-auth.ts`, `AbortSignal.timeout`). */
const TIME_LIMIT_NAMES: ReadonlySet<unknown> = new Set(['TimeoutError', 'RequestTimeLimitError', 'GitHubRequestTimeoutError']);
/** The server answered, whatever else the text says. */
const ANSWERED = /\bHTTP \d{3}\b|GraphQL:/;

interface Failure {
  code?: unknown;
  cause?: unknown;
  message?: unknown;
  stderr?: unknown;
  killed?: unknown;
  name?: unknown;
  _tag?: unknown;
  status?: unknown;
  response?: unknown;
}

/** `gh` or `glab` printed more than its `maxBuffer`: Node kills it, but the server answered. */
const TOO_LONG = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

function hasAnswer({ code, response }: Failure, text: string): boolean {
  return response !== undefined || code === TOO_LONG || ANSWERED.test(text);
}

/** The error proves that the server answered: an HTTP status, a GraphQL error, or more output than fits. */
export function isServerAnswer(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const { stderr, message, cause } = current as Failure;
    if (hasAnswer(current as Failure, `${typeof stderr === 'string' ? stderr : ''}\n${typeof message === 'string' ? message : ''}`)) return true;
    current = cause;
  }
  return false;
}

/**
 * A certificate nobody here trusts: a captive portal answers for the host, or a
 * company's own authority is known to `gh` and `glab` (the system's store) but
 * not to Node. The host did not answer, yet another program may reach it.
 */
export function isCertificateFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const { code, cause, stderr } = current as Failure;
    if (typeof code === 'string' && /^(?:ERR_TLS_CERT_|CERT_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|UNABLE_TO_(?:GET_ISSUER|VERIFY_LEAF))/.test(code)) return true;
    if (typeof stderr === 'string' && /\bx509: /.test(stderr)) return true;
    current = cause;
  }
  return false;
}

/** Wrapped errors count too, unless an answer from the server is anywhere in the chain of causes. */
export function isConnectionFailure(error: unknown): boolean {
  if (isCertificateFailure(error) || isServerAnswer(error)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const { code, cause, message, stderr, killed, name, status, _tag } = current as Failure;
    const text = `${typeof stderr === 'string' ? stderr : ''}\n${typeof message === 'string' ? message : ''}`;
    // 0 is a wrapper's word for "no status" (GitHubApiError), 500 Octokit's.
    if (typeof status === 'number' && status !== 500 && status !== 0) return false;
    if (typeof code === 'string' && CODES.test(code)) return true;
    // A program or request that ran out of time got no answer either.
    if (killed === true || TIME_LIMIT_NAMES.has(name) || _tag === 'TimeoutError') return true;
    if (TEXT.test(text)) return true;
    current = cause;
  }
  return false;
}
