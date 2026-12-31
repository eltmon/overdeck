/**
 * PAN-8083 — while the whole issue scrolls, the row of tabs sticks at the top of the issue's shell and the message box at its
 * bottom. This scroll margin keeps what `scrollIntoView` and the keyboard focus bring into view clear of both. It is
 * for the parts between them (the top band and the body of the tab), not for the shell: a `scroll-padding` there also
 * covers the sticky parts, so the browser scrolls to get a caret in the message box out of it, and a person who types
 * is thrown towards the end of the issue. The rows of a popup list are left out, as their list scrolls itself.
 */
export const CLEAR_OF_STICKY_CLASS = 'whole-scroll:[&_*:not([role=option],[role=menuitem])]:scroll-mt-[160px] whole-scroll:[&_*:not([role=option],[role=menuitem])]:scroll-mb-[180px]';
