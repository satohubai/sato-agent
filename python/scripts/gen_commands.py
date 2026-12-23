#!/usr/bin/env python3
"""Writes src/sato_agent/_commands.py from the kit's own command table.

The table is what ``node bin/sato-agent.js help --json`` prints (``src/commands.js``), so this package
keeps no list of its own. Run it after a command is added or changed:

    python3 python/scripts/gen_commands.py          # write the file
    python3 python/scripts/gen_commands.py --check  # exit 1 if the file is out of date

The kit is run with an empty temporary folder, so no wallet is opened and every command is listed.
It needs Node and the kit's installed dependencies (``npm ci`` at the repository root).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
TARGET = HERE.parent / "src" / "sato_agent" / "_commands.py"

#: Commands that get no method, and why.
SKIPPED = {
    "mcp": "a server that runs until its host leaves: use SatoAgentMCP",
    "restore": "reads the backup from standard input, which this package keeps closed: run it in a terminal",
    "auto daemon": "runs until it is ended: start it in a terminal or as a service, or call auto_run_due",
}


class NoTable(Exception):
    """``help --json`` did not print a command table."""


def read_table(entry: Path = REPO / "bin" / "sato-agent.js") -> list[dict]:
    node = shutil.which("node")
    if node is None:
        raise NoTable("node is not on PATH")
    with tempfile.TemporaryDirectory() as folder:
        env = {**os.environ, "HOME": folder, "SATO_AGENT_HOME": os.path.join(folder, "kit")}
        done = subprocess.run(
            [node, str(entry), "help", "--json"],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            env=env,
            timeout=60,
            check=False,
        )
    try:
        document = json.loads(done.stdout.decode("utf-8"))
        rows = document["commands"]
        return [
            {
                "command": str(row["command"]),
                "kind": str(row["kind"]),
                "exit_codes": [int(code) for code in row["exit_codes"]],
                "summary": str(row["summary"]),
            }
            for row in rows
        ]
    except (ValueError, KeyError, TypeError) as error:
        raise NoTable(
            f"`help --json` did not print a command table (exit {done.returncode}; "
            "are the kit's dependencies installed?)"
        ) from error


def method_name(command: str) -> str:
    return command.replace(" ", "_").replace("-", "_")


def render(table: list[dict]) -> str:
    lines = [
        "# Written by python/scripts/gen_commands.py from `sato-agent help --json`. Do not edit by hand.",
        '"""One method for each command of the kit, from the kit\'s own command table."""',
        "",
        "from __future__ import annotations",
        "",
        "from typing import Any",
        "",
        "#: (command, kind, exit codes, summary), in the kit's order.",
        "COMMANDS: tuple[tuple[str, str, tuple[int, ...], str], ...] = (",
    ]
    for row in table:
        codes = ", ".join(str(code) for code in row["exit_codes"])
        lines.append(
            f"    ({row['command']!r}, {row['kind']!r}, ({codes},), {row['summary']!r}),"
        )
    lines += [
        ")",
        "",
        "",
        "class CommandMethods:",
        '    """Each method is ``run(<its command>, *args)``: the arguments are the command line\'s own."""',
        "",
        "    def run(self, command: str, *args: str, timeout: float | None = None) -> dict[str, Any]:",
        "        raise NotImplementedError",
    ]
    for row in table:
        if row["command"] in SKIPPED:
            continue
        doc = f"`{row['command']}` ({row['kind']}): {row['summary']}".replace("\\", "\\\\").replace('"""', "'''")
        lines += [
            "",
            f"    def {method_name(row['command'])}(self, *args: str, timeout: float | None = None) -> dict[str, Any]:",
            f'        """{doc}"""',
            f"        return self.run({row['command']!r}, *args, timeout=timeout)",
        ]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="only say whether the file is up to date")
    args = parser.parse_args(argv)
    try:
        text = render(read_table())
    except NoTable as error:
        print(f"gen_commands: {error}. Nothing was written.", file=sys.stderr)
        return 1
    if args.check:
        if TARGET.exists() and TARGET.read_text(encoding="utf-8") == text:
            return 0
        print(f"gen_commands: {TARGET.name} is out of date; run this script without --check.", file=sys.stderr)
        return 1
    TARGET.write_text(text, encoding="utf-8")
    print(f"gen_commands: wrote {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
