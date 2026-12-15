"""Generate docs/CLI.md from the okf.py argparse definitions (PRD D17).

The reference is built from parser structure, not format_help(), because
argparse help text changes between Python versions and terminal widths.
Regenerate with: PYTHONPATH=scripts python3 -m okf.clidoc > docs/CLI.md
"""

from __future__ import annotations

import argparse
import sys

from okf.cli import build_parsers

HEADER = """# okf.py command reference

Generated from the argparse definitions in `scripts/okf/`. Do not edit by hand; regenerate with:

```bash
PYTHONPATH=scripts python3 -m okf.clidoc > docs/CLI.md
```

Run a command as `python3 scripts/okf.py <command> [arguments]`. `python3 scripts/okf.py --version` prints the version.

## Bundle resolution

Every command except `init` takes `--bundle`. When it is not given, the bundle root is the first of:

1. the `OKF_BUNDLE` environment variable, when it is set and not empty;
2. the `bundle:` value of the first `.okf.yml` found in the current directory or its parents, up to and including the nearest directory that contains `.git` (only the current directory is checked when there is no `.git` above it); the value is relative to the `.okf.yml` file;
3. the current directory.

Relative `--bundle` and `OKF_BUNDLE` values are relative to the current directory.

## Walk ignore rules

Commands that read the bundle skip:

- any path component that starts with `.` (for example `.github/`, `.okf/`, `.hidden.md`), except the bundle root's own name;
- any `node_modules` directory;
- globs listed under `ignore:` in `.okf/config.yml`.

Each glob is matched with Python's `fnmatch.fnmatchcase` against the file's bundle-relative path and against each parent directory's bundle-relative path; a trailing `/` is ignored. `*` also matches `/`, so `drafts/*` covers every file below `drafts/`.

Symlinked directories are not followed. A file that does not parse is reported and skipped; it never stops a command.
"""


def _cell(text: str) -> str:
    collapsed = " ".join(text.split())
    return collapsed.replace("|", "\\|").replace("<", "&lt;").replace(">", "&gt;")


def _argument_name(action: argparse.Action) -> str:
    if not action.option_strings:
        return f"`<{action.dest}>`"
    flags = ", ".join(action.option_strings)
    if action.nargs == 0:
        return f"`{flags}`"
    metavar = action.metavar if isinstance(action.metavar, str) else action.dest.upper()
    return f"`{flags} {metavar}`"


def _default(action: argparse.Action) -> str:
    if action.default in (None, False, argparse.SUPPRESS) or not action.option_strings:
        return "-"
    return f"`{action.default}`"


def _help(action: argparse.Action) -> str:
    text = action.help or ""
    if action.choices is not None:
        text = f"{text} Choices: {', '.join(str(choice) for choice in action.choices)}.".strip()
    return _cell(text)


def _command_section(name: str, parser: argparse.ArgumentParser) -> list[str]:
    lines = [f"## `{name}`", "", parser.description or "", "", "| Argument | Required | Default | Help |", "| --- | --- | --- | --- |"]
    for action in parser._actions:
        if isinstance(action, argparse._HelpAction):
            continue
        optional = action.nargs in ("*", "?") if not action.option_strings else not action.required
        required = "no" if optional else "yes"
        lines.append(f"| {_argument_name(action)} | {required} | {_default(action)} | {_help(action)} |")
    for group in parser._mutually_exclusive_groups:
        flags = ", ".join(action.option_strings[0] for action in group._group_actions)
        rule = "is required" if group.required else "may be given"
        lines.extend(["", f"One of {flags} {rule}."])
    lines.append("")
    return lines


def render_markdown() -> str:
    _root, by_name = build_parsers()
    lines = [HEADER]
    for name, parser in by_name.items():
        lines.extend(_command_section(name, parser))
    return "\n".join(lines).rstrip("\n") + "\n"


if __name__ == "__main__":
    sys.stdout.write(render_markdown())
