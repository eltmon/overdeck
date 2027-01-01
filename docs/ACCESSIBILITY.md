# Accessibility: what is checked, and how

Overdeck does not yet meet WCAG 2.2 AA. The checks here stop a pull request from making it worse (PAN-7927). Today's problems are written down in lists that may only get shorter.

## Lint

The ESLint step of `npm run lint`, and `npm run lint:changed`, check every `.tsx` file of `src/dashboard/frontend/src` except tests. The rules come from `eslint-plugin-jsx-a11y` and are set in `A11Y_RULES` of `eslint.config.js`.

| Rule (`jsx-a11y/…`) | What it refuses | WCAG |
| --- | --- | --- |
| `control-has-associated-label` | a button, link or other control without text or `aria-label`, such as an icon button | 4.1.2 |
| `label-has-associated-control` | a `<label>` that neither contains its field nor names it with `htmlFor` | 1.3.1, 3.3.2 |
| `alt-text` | an image without `alt`; a decorative image has `alt=""` | 1.1.1 |
| `iframe-has-title` | a frame without `title` | 4.1.2 |
| `heading-has-content` | an empty heading | 1.3.1 |
| `aria-props`, `aria-proptypes` | an `aria-*` attribute that does not exist, or a value that it does not take | 4.1.2 |
| `aria-role`, `aria-unsupported-elements` | a role that does not exist, or ARIA on an element such as `<meta>` | 4.1.2 |
| `role-has-required-aria-props`, `role-supports-aria-props` | a role without an attribute that it needs, or with one that it does not know | 4.1.2 |

Three things the rules do not see:

- **A `title` alone** counts as no name for an icon button. Write the same words as `aria-label`.
- **A field without a label.** `control-has-associated-label` ignores `<input>` and `<textarea>`, because their label often stands in another component. axe finds them on the built page.
- **Click handlers on a `<div>`, `autoFocus` and `tabIndex`.** Those rules are off: many hits are right as they are. Try the page with the keyboard.

An inline `eslint-disable` has no effect, because lint runs with `--no-inline-config`.

### The list of today's files

`eslint-a11y-allowlist.json` names the files that broke a rule when the rules were turned on. The rules are off in them. To take a file off the list:

1. Remove its path from `eslint-a11y-allowlist.json`.
2. Run `npx eslint <the file> --no-inline-config` and repair what it reports.
3. Commit both together. A shorter list needs no reason.

A commit that adds a path must name an issue in its message, or `npm run lint:ratchet-audit` rejects it. Add one only when main broke a file before this check reached it.

### What it costs

The rules add about 1 second to the ESLint step: 0.74 s in the rules and 0.2 s to load the plugin, measured on 2027-01-01 over all `.tsx` files of the page with `TIMING=all`.
