"""okf.py subcommands, one module each (PRD D16).

A command module defines NAME, HELP, DESCRIPTION, add_arguments(parser) and
run(args) -> int. Modules are discovered by name, sorted; names that start
with "_" are skipped. Adding a command means adding a file here.
A module may set TAKES_BUNDLE = False to get no --bundle option.
"""

from __future__ import annotations

import importlib
import pkgutil
from types import ModuleType


def iter_commands() -> list[ModuleType]:
    names = sorted(info.name for info in pkgutil.iter_modules(__path__) if not info.name.startswith("_"))
    return [importlib.import_module(f"{__name__}.{name}") for name in names]
