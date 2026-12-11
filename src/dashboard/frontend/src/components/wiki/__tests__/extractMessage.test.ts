import { describe, expect, it } from 'vitest';
import { extractMessage, projectKeyOfWikiRoot } from '../extractMessage';

describe('extractMessage', () => {
  it('claude-code gives /okf extract "Title"', () => {
    expect(extractMessage('Title', 'claude-code')).toBe('/okf extract "Title"');
  });

  it('codex gives $okf extract "Title"', () => {
    expect(extractMessage('Title', 'codex')).toBe('$okf extract "Title"');
  });

  it('a missing harness is treated as claude-code', () => {
    expect(extractMessage('Title', null)).toBe('/okf extract "Title"');
    expect(extractMessage('Title', undefined)).toBe('/okf extract "Title"');
  });

  it('a harness with no skill mention gives null', () => {
    expect(extractMessage('Title', 'pi')).toBeNull();
  });

  it('a title with a double quote is escaped', () => {
    expect(extractMessage('He said "hi"', 'codex')).toBe('$okf extract "He said \\"hi\\""');
  });
});

describe('projectKeyOfWikiRoot', () => {
  it('reads project: and knowledge: roots and rejects workspace: and issue:', () => {
    expect(projectKeyOfWikiRoot('project:k')).toBe('k');
    expect(projectKeyOfWikiRoot('knowledge:k')).toBe('k');
    expect(projectKeyOfWikiRoot('workspace:x')).toBeNull();
    expect(projectKeyOfWikiRoot('issue:PAN-1')).toBeNull();
  });
});
