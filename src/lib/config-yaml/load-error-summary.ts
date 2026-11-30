/**
 * PAN-5720: a js-yaml error's message and `mark.snippet`, and a yaml-package YAMLParseError's
 * message, quote the source lines around the fault,
 * and config.yaml holds API keys, so a malformed file would put a key in the log. Log only the
 * reason and position for a YAML error, and only the code or name for anything else.
 */
export function configLoadErrorSummary(error: unknown): string {
  const e = error as { name?: unknown; reason?: unknown; mark?: { line?: unknown; column?: unknown }; code?: unknown };
  if (e?.name === 'YAMLException') {
    const reason = typeof e.reason === 'string' && e.reason ? e.reason : 'invalid YAML';
    const line = typeof e.mark?.line === 'number' ? e.mark.line + 1 : null;
    const column = typeof e.mark?.column === 'number' ? e.mark.column + 1 : null;
    return line === null ? reason : `${reason} at line ${line}${column === null ? '' : `, column ${column}`}`;
  }
  // The yaml package's YAMLParseError quotes the failing line too: report its code and position.
  const linePos = (error as { linePos?: Array<{ line?: unknown; col?: unknown }> })?.linePos?.[0];
  if (e?.name === 'YAMLParseError' || e?.name === 'YAMLWarning') {
    const code = typeof e.code === 'string' ? e.code : 'invalid YAML';
    return typeof linePos?.line === 'number' ? `${code} at line ${linePos.line}${typeof linePos.col === 'number' ? `, column ${linePos.col}` : ''}` : code;
  }
  if (typeof e?.code === 'string') return e.code;
  return typeof e?.name === 'string' && e.name ? e.name : 'unknown error';
}
