---
type: Policy
title: Schema
description: Taxonomy, voice rule and coverage topics for this bundle.
x_visibility_default: private
---

# Schema

The conventions this bundle follows. People and agents update this page together as the bundle grows.

## Taxonomy {#taxonomy}

- `references/` holds captured sources, one `type: Source` page each. Sources are verbatim and never edited.
- `answers/` holds answers filed back from questions, one `type: Answer` page each.
- Other directories hold compiled concepts, one idea per page. Name directories after the domain, for example `billing/` or `frontend/`.

## Voice rule {#voice-rule}

State facts as facts. Put attribution in `sources`, not in the prose. Hedge in plain words, and only where the evidence is weak.

## Coverage topics {#coverage-topics}

List the topics this bundle must cover, one bullet each (`- billing`). `okf.py lint` reports a topic with no concept, or with no update in `coverage.quiet_days` days (default 90), as `L_COVERAGE_QUIET`.

## Visibility {#visibility}

`x_visibility_default` above sets the default for `okf.py publish`: `private` keeps every concept off the public site unless the concept sets `x_visibility: public`.
