/**
 * PAN-8197: operations of an MCP server that no managed bot gets, whatever the operator thinks of the server. The operator allows one
 * operation by its name and description. That says nothing when the operation runs what its arguments say: a command, a piece of
 * code, a request to any address, or another tool. And one that hands out a credential would give the bot what the broker keeps from it.
 *
 * Known by its name, so a server that hides such an operation behind another name is not caught here. It still asks each time,
 * unless the server calls it read-only.
 */

const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** One of these words is enough. */
const SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'shell', 'powershell', 'terminal', 'repl', 'workbench', 'codeinterpreter', 'eval']);
const RUNS: ReadonlySet<string> = new Set(['run', 'exec', 'execute', 'evaluate', 'invoke', 'call']);
const ANYTHING: ReadonlySet<string> = new Set(['command', 'commands', 'cmd', 'code', 'script', 'scripts', 'python', 'javascript', 'js', 'typescript', 'node', 'tool', 'tools', 'proxy', 'api', 'request']);
const HANDS_OUT: ReadonlySet<string> = new Set(['get', 'read', 'fetch', 'export', 'reveal', 'show', 'list', 'create', 'generate', 'mint', 'issue', 'retrieve']);
const CREDENTIAL = /(?:secrets?|credentials?|passwords?|tokens?|api ?keys?|private ?keys?|access ?keys?)(?: values?)?$/;
/** The tools of Composio that only look something up. Its others run tools, requests or commands, or connect accounts. */
const COMPOSIO_LOOKS: ReadonlySet<string> = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']);

export function isOpenEndedTool(name: string): boolean {
  if (/^composio_/i.test(name)) return !COMPOSIO_LOOKS.has(name.toUpperCase());
  const words = wordsOf(name);
  return words.some((word) => SHELLS.has(word))
    || (words.some((word) => RUNS.has(word)) && words.some((word) => ANYTHING.has(word)))
    || (words.includes('code') && words.includes('interpreter'))
    || (words.some((word) => HANDS_OUT.has(word)) && CREDENTIAL.test(words.join(' ')));
}
