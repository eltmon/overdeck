"""Generate the command table in docs/USAGE.md from the table in SKILL.md (PRD OKF-9 D4, D5).

SKILL.md's `## Commands` table is the one list of /okf verbs. Regenerate with:
PYTHONPATH=scripts python3 -m okf.usagedoc
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / "SKILL.md"
USAGE = ROOT / "docs" / "USAGE.md"
BEGIN = "<!-- OKF:VERBS:BEGIN -->"
END = "<!-- OKF:VERBS:END -->"
TABLE_HEADER = ["Command", "Kind", "What it does"]
KINDS = ("CLI", "playbook", "both")
CELL_BREAK = re.compile(r"(?<!\\)\|")
COMMAND = re.compile(r"^`/okf ([a-z][a-z-]*)(?: [^`]*)?`$")


@dataclass(frozen=True)
class Verb:
    name: str  # the first word after /okf: the okf.py subcommand or the references/ops/<name>.md playbook
    command: str  # the command cell as written, backticks included
    kind: str
    summary: str


def _cells(line: str) -> list[str]:
    return [cell.strip() for cell in CELL_BREAK.split(line.strip())[1:-1]]


def parse_verbs(text: str) -> list[Verb]:
    """Parse the Commands table; raise ValueError on a missing table or a bad row."""
    lines = text.splitlines()
    header = next((i for i, line in enumerate(lines) if line.startswith("|") and _cells(line) == TABLE_HEADER), None)
    if header is None:
        raise ValueError(f"no table with the header {' | '.join(TABLE_HEADER)}")
    verbs: list[Verb] = []
    for line in lines[header + 2 :]:
        if not line.startswith("|"):
            break
        cells = _cells(line)
        match = COMMAND.match(cells[0]) if len(cells) == 3 else None
        if match is None or cells[1] not in KINDS or not cells[2]:
            raise ValueError(f"bad command row: {line}")
        verbs.append(Verb(match.group(1), cells[0], cells[1], cells[2]))
    return verbs


def render_table(verbs: list[Verb]) -> str:
    lines = ["| Command | What it does | Reference |", "| --- | --- | --- |"]
    for verb in verbs:
        links = []
        if verb.kind in ("CLI", "both"):
            links.append(f"[CLI](CLI.md#{verb.name})")
        if verb.kind in ("playbook", "both"):
            links.append(f"[playbook](../references/ops/{verb.name}.md)")
        lines.append(f"| {verb.command} | {verb.summary} | {', '.join(links)} |")
    return "\n".join(lines) + "\n"


def updated_usage(usage: str, skill: str) -> str:
    """Return docs/USAGE.md with the text between the markers replaced by the generated table."""
    if usage.count(BEGIN) != 1 or usage.count(END) != 1:
        raise ValueError(f"docs/USAGE.md must hold {BEGIN} and {END} once each")
    before, rest = usage.split(BEGIN)
    after = rest.split(END)[1]
    return f"{before}{BEGIN}\n{render_table(parse_verbs(skill))}{END}{after}"


def main() -> int:
    USAGE.write_text(updated_usage(USAGE.read_text(encoding="utf-8"), SKILL.read_text(encoding="utf-8")), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
