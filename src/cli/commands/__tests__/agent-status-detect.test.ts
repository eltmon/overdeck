import { describe, expect, it } from 'vitest';

import { detectStatus } from '../agent-status.js';
import {
  CLAUDE_RESUME_QUESTION_NEW,
  CLAUDE_RESUME_QUESTION_OLD,
} from '../../../../tests/fixtures/claude-resume-question.js';

describe('detectStatus on the Claude resume question (PAN-8357)', () => {
  it.each([
    ['old', CLAUDE_RESUME_QUESTION_OLD],
    ['new', CLAUDE_RESUME_QUESTION_NEW],
  ])('reads the %s screen as stuck', (_words, screen) => {
    expect(detectStatus(screen)).toEqual({ status: 'stuck', detail: 'Stuck at session resume prompt' });
  });
});
