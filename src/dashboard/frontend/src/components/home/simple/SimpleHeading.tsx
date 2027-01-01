/**
 * The heading of a first screen that took the place of another one (PAN-8315). It takes the focus, because
 * the control that had it is gone, and a screen reader then reads the new screen. Give it a `key` for each screen.
 */
import type { ReactNode } from 'react';

const focusOnce = (heading: HTMLHeadingElement | null) => heading?.focus();

export function SimpleHeading({ children }: { children: ReactNode }) {
  return <h1 ref={focusOnce} tabIndex={-1} className="display-lg text-balance outline-none max-[820px]:!text-[32px]">{children}</h1>;
}
