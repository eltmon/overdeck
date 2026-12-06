import { beforeEach, describe, expect, it } from 'vitest';

import { HOME_RECENT_SKILLS_KEY, loadRecentSkills, pickedInText, rememberSkill, rewriteSkillMentions } from '../homeSkills';

beforeEach(() => {
  localStorage.clear();
});

describe('home skill recents (PAN-6034)', () => {
  it('keeps the five most recent names, newest first, without duplicates', () => {
    for (const name of ['a', 'b', 'c', 'a', 'd', 'e', 'f']) rememberSkill(name);
    expect(loadRecentSkills()).toEqual(['f', 'e', 'd', 'a', 'c']);
  });

  it('reads an unparsable value as no recents', () => {
    localStorage.setItem(HOME_RECENT_SKILLS_KEY, '{oops');
    expect(loadRecentSkills()).toEqual([]);
  });
});

describe('picked skills (PAN-6034)', () => {
  it('rewrites a picked /name to $name and leaves typed paths alone', () => {
    expect(rewriteSkillMentions('/bug-fix see /usr', ['bug-fix'], 'dollar')).toBe('$bug-fix see /usr');
    expect(rewriteSkillMentions('echo $HOME then /bug-fix', ['bug-fix'], 'dollar')).toBe('echo $HOME then $bug-fix');
  });

  it('rewrites a picked $name to /name and leaves an unpicked /review', () => {
    expect(rewriteSkillMentions('$bug-fix x /review', ['bug-fix'], 'slash')).toBe('/bug-fix x /review');
  });

  it('returns the text unchanged without a mention form', () => {
    expect(rewriteSkillMentions('/bug-fix x', ['bug-fix'], null)).toBe('/bug-fix x');
  });

  it('finds only whole tokens', () => {
    expect(pickedInText(['bug-fix'], 'fix /bug-fixes')).toEqual([]);
    expect(pickedInText(['bug-fix', 'docx'], 'run $bug-fix now')).toEqual(['bug-fix']);
  });
});
