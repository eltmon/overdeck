/**
 * The answers of a machine for one chat whose every part is long or wide (PAN-8340): title, folder, branch,
 * a table, a line of code, a command with its output, and one subagent.
 */
import { conversation } from './phone-screens';

const at = '2026-12-29T12:00:00.000Z';
const FOLDER = '/home/dev/projects/customer-portal/workspaces/feature-invoice-export-with-attachments';
export const WIDE_TITLE = 'Export the invoices of a customer with all their attachments as one file';
export const WIDE_FOLDER = FOLDER;
export const WIDE_BRANCH = 'feature/invoice-export-with-attachments-and-totals';
/** With a hash, because `open` waits for the fixed answer of the plain address. */
export const WIDE_URL = '/m?conversation=conv-2#wide';

const TABLE = [
  '| File | What it does | Lines | Covered by | Last change |',
  '| --- | --- | --- | --- | --- |',
  ...['collect_invoices', 'write_attachments', 'sum_the_totals'].map((name) =>
    `| \`src/export/${name}_of_one_customer.ts\` | reads the invoices and passes them on to the next step of the export | 240 | \`${name}.test.ts\` | 29 December 2026 |`),
].join('\n');
const CODE = `\`\`\`ts\nexport const collectInvoices = async (customer: Customer, options: ExportOptions): Promise<ReadonlyArray<InvoiceWithAttachments>> => readAll(customer.id, { ...options, attachments: true });\n\`\`\``;

const TEXTS = [
  'Please export all invoices of a customer into one file, with the attachments.',
  `I split the export into three steps:\n\n${TABLE}\n\nEach step has its own test.`,
  'How does the first step read the invoices?',
  `It reads them page by page:\n\n${CODE}\n\nThe attachments come with the same request.`,
  'Does the whole export pass?',
];
const LAST = 'Yes. All three steps pass, and the file of the largest customer has 1,204 invoices.';

const messages = [...TEXTS, LAST].map((text, i) => ({
  id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text, createdAt: `2026-12-29T12:0${i}:00.000Z`, completedAt: `2026-12-29T12:0${i}:30.000Z`, sequence: i * 10 + 1,
}));
const command = `npx vitest run ${['collect_invoices', 'write_attachments', 'sum_the_totals'].map((name) => `src/export/${name}_of_one_customer.test.ts`).join(' ')}`;
const workLog = [{
  id: 'w1', createdAt: '2026-12-29T12:05:10.000Z', label: 'Bash', toolTitle: 'Bash', tone: 'tool', command, toolInput: { command }, sequence: 45,
  result: `${'PASS src/export/collect_invoices_of_one_customer.test.ts '.repeat(6)}\n3 files, 41 tests`,
}];
const SUBAGENT = { agentId: 'a1', agentType: 'Explore', description: 'Find every reader of the invoices', status: 'done', spawnDepth: 1 };

export const wideConversation = (extra: Record<string, unknown> = {}) => ({
  ...conversation(2, WIDE_TITLE), harness: 'claude-code', model: 'claude-opus-5-6', cwd: FOLDER, branch: WIDE_BRANCH, isWorktree: true, totalCost: 12.4, issueId: 'PAN-90001', ...extra,
});

/** `waits`: one answer is not new and ends with a question for the operator. */
export function wideApi({ subagent = true, row = {}, waits = false }: { subagent?: boolean; row?: Record<string, unknown>; waits?: boolean } = {}): Record<string, unknown> {
  return {
    '/api/conversations/conv-2': wideConversation(row),
    '/api/conversations/conv-2/messages': { messages, workLog, streaming: false, subagents: subagent ? [SUBAGENT] : [] },
    '/api/conversations/conv-2/questions': {
      complete: true, tracksSeen: true,
      rows: [0, 2, 4].map((i) => ({
        id: `m${i}`, messageId: `m${i}`, position: i * 10 + 1, at, label: TEXTS[i], isNew: i > 0 && !waits, ...(waits && i === 2 ? { waits: { question: 'Shall I read them in parallel?', messageId: 'm3', position: 31, at } } : {}), answer: { messageId: `m${i + 1}`, position: i * 10 + 11, at, label: 'The answer' },
      })),
    },
    '/api/conversations/conv-2/bookmarks': { bookmarks: [] },
    '/api/conversations/conv-2/about': { summary: 'It exports the invoices of a customer.', messageCount: 6, generatedAt: null },
  };
}
export const WIDE_LAST_ANSWER = LAST;
