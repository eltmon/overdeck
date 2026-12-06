import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { homeSkillMenuChrome } from '../HomeSkillMenuChrome';

function renderChrome(project: string | undefined, menu: { char: '/' | '$'; filter: string; skillRowsShown: number; skillTotal: number }) {
  const { header, footer } = homeSkillMenuChrome(project)(menu);
  return render(<div>{header}{footer}</div>);
}

describe('homeSkillMenuChrome (PAN-6034 FR-8)', () => {
  it('names the project and counts the filtered skills in the $ menu', () => {
    const { getByTestId } = renderChrome('overdeck', { char: '$', filter: 'rev', skillRowsShown: 3, skillTotal: 12 });
    expect(getByTestId('home-skill-menu-header')).toHaveTextContent('Skills in overdeck');
    expect(getByTestId('home-skill-menu-header')).toHaveTextContent('3 of 12');
    expect(getByTestId('home-skill-menu-footer')).toHaveTextContent('↑↓ move · ↵ insert · Esc close');
  });

  it('shows the global scope and asks for a project without one', () => {
    const { getByTestId, getByRole } = renderChrome(undefined, { char: '$', filter: '', skillRowsShown: 12, skillTotal: 12 });
    expect(getByTestId('home-skill-menu-header')).toHaveTextContent('Skills turned on everywhere');
    expect(getByTestId('home-skill-menu-header')).toHaveTextContent('12');
    expect(getByTestId('home-skill-menu-footer')).toHaveTextContent('Pick a project to add its project skills.');
    expect(getByRole('link', { name: 'Skill settings' })).toHaveAttribute('href', '/skills');
  });

  it('titles the / menu "Commands and skills"', () => {
    expect(renderChrome('overdeck', { char: '/', filter: '', skillRowsShown: 4, skillTotal: 4 }).getByTestId('home-skill-menu-header')).toHaveTextContent('Commands and skills in overdeck');
    expect(renderChrome(undefined, { char: '/', filter: '', skillRowsShown: 4, skillTotal: 4 }).getAllByTestId('home-skill-menu-header')[1]).toHaveTextContent(/^Commands and skills4$/);
  });
});
