import { describe, expect, it } from 'vitest';
import { claudeSlashCommandText, isBuiltInSlashCommandRecord, piSkillCommandText } from '../transcript-slash-commands.js';

describe('claudeSlashCommandText', () => {
  it('normalises the real dfai skill-form record with args', () => {
    const text =
      '<command-message>pan-consolidate-conversations</command-message>\n<command-name>/pan-consolidate-conversations</command-name>\n<command-args>And then recontinue the stream and dfai fort 3d gauntlet loop, but make it so that its the last gauntlet loop (as they finish dont start new ones)</command-args>';
    expect(claudeSlashCommandText(text)).toBe(
      '/pan-consolidate-conversations And then recontinue the stream and dfai fort 3d gauntlet loop, but make it so that its the last gauntlet loop (as they finish dont start new ones)',
    );
  });

  it('normalises the skill-form record without an args tag', () => {
    const text =
      '<command-message>pan-consolidate-conversations</command-message>\n<command-name>/pan-consolidate-conversations</command-name>';
    expect(claudeSlashCommandText(text)).toBe('/pan-consolidate-conversations');
  });

  it('normalises the built-in /login record with an empty args tag', () => {
    const text =
      '<command-name>/login</command-name>\n            <command-message>login</command-message>\n            <command-args></command-args>';
    expect(claudeSlashCommandText(text)).toBe('/login');
  });

  it('keeps internal newlines in multi-line args', () => {
    const text =
      '<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>line one\nline two</command-args>';
    expect(claudeSlashCommandText(text)).toBe('/loop line one\nline two');
  });

  it('captures args up to the last closing tag when args contain a literal closing tag', () => {
    const text =
      '<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>foo</command-args>bar</command-args>';
    expect(claudeSlashCommandText(text)).toBe('/x foo</command-args>bar');
  });

  it('keeps a colon in a plugin command name', () => {
    const text = '<command-message>qa-only</command-message>\n<command-name>/gstack:qa-only</command-name>';
    expect(claudeSlashCommandText(text)).toBe('/gstack:qa-only');
  });

  it('returns null for text with extra content outside the tags', () => {
    const text =
      '<system-reminder>context\n<command-name>/x</command-name>\n<command-message>x</command-message>\n</system-reminder>';
    expect(claudeSlashCommandText(text)).toBeNull();
  });

  it('returns null for a bare command-name record with no command-message', () => {
    expect(claudeSlashCommandText('<command-name>/compact</command-name>')).toBeNull();
  });

  it('returns null when two command-name tags are present', () => {
    const text =
      '<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-name>/y</command-name>';
    expect(claudeSlashCommandText(text)).toBeNull();
  });

  it('returns null for plain typed text that is not a record', () => {
    expect(claudeSlashCommandText('/foo bar')).toBeNull();
  });
});

describe('piSkillCommandText', () => {
  it('normalises a pi skill block with args', () => {
    const text = '<skill name="review" location="/x/SKILL.md">\nReferences are relative to /x.\n\nBody\n</skill>\n\ncheck the diff';
    expect(piSkillCommandText(text)).toBe('/skill:review check the diff');
  });

  it('normalises a pi skill block without args', () => {
    const text = '<skill name="review" location="/x/SKILL.md">\nReferences are relative to /x.\n\nBody\n</skill>';
    expect(piSkillCommandText(text)).toBe('/skill:review');
  });

  it('returns null for non-skill text', () => {
    expect(piSkillCommandText('just a regular message')).toBeNull();
  });
});

describe('isBuiltInSlashCommandRecord (PAN-5690 review: D4 amendment)', () => {
  it('returns true for the built-in /login record (name-first shape)', () => {
    const text =
      '<command-name>/login</command-name>\n            <command-message>login</command-message>\n            <command-args></command-args>';
    expect(isBuiltInSlashCommandRecord(text)).toBe(true);
  });

  it('returns false for the skill-form record (message-first shape)', () => {
    const text =
      '<command-message>pan-consolidate-conversations</command-message>\n<command-name>/pan-consolidate-conversations</command-name>';
    expect(isBuiltInSlashCommandRecord(text)).toBe(false);
  });

  it('returns false for a bare command-name record with no command-message', () => {
    expect(isBuiltInSlashCommandRecord('<command-name>/compact</command-name>')).toBe(false);
  });

  it('returns false for plain typed text that is not a record', () => {
    expect(isBuiltInSlashCommandRecord('/foo bar')).toBe(false);
  });
});
