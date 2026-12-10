/**
 * Tests for formatProjectLine (PAN-6385).
 */

import { describe, expect, it } from 'vitest';
import { formatProjectLine } from '../format.js';
import type { ConversationProject } from '../../../../lib/conversations/effective-project.js';

describe('formatProjectLine', () => {
  it('returns null for null', () => {
    expect(formatProjectLine(null)).toBeNull();
  });

  it('formats a registered, assigned project with the folder outside hint', () => {
    const project: ConversationProject = {
      key: 'edsresearch',
      name: 'EdsResearch',
      source: 'assigned',
      registered: true,
      path: '/home/u/Projects/edsresearch',
      folderOutsideProject: true,
    };
    expect(formatProjectLine(project)).toBe(
      'EdsResearch (edsresearch) · assigned · folder outside project (/home/u/Projects/edsresearch)',
    );
  });

  it('formats a registered, folder-matched project with no outside hint', () => {
    const project: ConversationProject = {
      key: 'app',
      name: 'App',
      source: 'folder',
      registered: true,
      path: '/p/app',
      folderOutsideProject: false,
    };
    expect(formatProjectLine(project)).toBe('App (app) · from folder');
  });

  it('formats an unregistered override', () => {
    const project: ConversationProject = {
      key: 'ghost',
      name: null,
      source: 'assigned',
      registered: false,
      path: null,
      folderOutsideProject: false,
    };
    expect(formatProjectLine(project)).toBe('ghost (not registered) · assigned');
  });
});
