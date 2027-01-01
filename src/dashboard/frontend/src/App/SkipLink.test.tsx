import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';

import { MAIN_CONTENT_ID, SkipLink } from './SkipLink';

it('moves the focus to the content and leaves the address alone (PAN-8431)', async () => {
  const user = userEvent.setup();
  render(
    <>
      <SkipLink />
      <button type="button">Menu</button>
      <main id={MAIN_CONTENT_ID}><button type="button">First in the page</button></main>
    </>,
  );
  const address = window.location.href;

  await user.tab();
  expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveFocus();
  await user.keyboard('{Enter}');

  const main = screen.getByRole('main');
  expect(main).toHaveFocus();
  expect(window.location.href).toBe(address);

  await user.tab();
  expect(screen.getByRole('button', { name: 'First in the page' })).toHaveFocus();
  // A click on empty space must not give the page the focus: typing on Home needs it on the body.
  expect(main).not.toHaveAttribute('tabindex');
});
