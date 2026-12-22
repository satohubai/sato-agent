"""Runs the installed ``sato-agent`` command line with ``--json`` and returns what it says.

This package is not a port of the kit. The wallet, the limits and every signature stay in the Node
program; this only starts it, with a list of arguments and no shell.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from collections.abc import Mapping, Sequence
from typing import Any

from ._commands import CommandMethods
from .errors import CliTimeout, NotStarted, check

#: Seconds one run may take. Stopping a run that is spending leaves its outcome unknown, so this is long.
DEFAULT_TIMEOUT = 300.0

_WORD = re.compile(r"[a-z][a-z0-9-]*")


def resolve_cli(cli: str | os.PathLike[str] | Sequence[str]) -> list[str]:
    """The start of every command line: one program, or a list such as ``["node", ".../sato-agent.js"]``."""
    if isinstance(cli, (str, os.PathLike)):
        program, rest = os.fspath(cli), []
    else:
        parts = [os.fspath(part) for part in cli]
        if not parts:
            raise ValueError("cli is empty")
        program, rest = parts[0], parts[1:]
    program = os.path.expanduser(program)  # no shell reads it, so "~" is opened here
    found = shutil.which(program) or program
    # Windows runs a .cmd through its own shell, which reads characters in an argument as commands.
    if os.name == "nt" and found.lower().endswith((".cmd", ".bat")):
        raise NotStarted(
            'On Windows, give cli as ["node", "<path to sato-agent>/bin/sato-agent.js"]: the .cmd '
            "launcher would pass arguments through a shell."
        )
    return [found, *rest]


def build_env(
    home: str | os.PathLike[str] | None, env: Mapping[str, str] | None
) -> dict[str, str]:
    """``env`` on top of this process's environment, then ``home`` as ``SATO_AGENT_HOME``."""
    merged = {**os.environ, **(env or {})}
    if home is not None:
        merged["SATO_AGENT_HOME"] = os.fspath(home)
    return merged


class SatoAgent(CommandMethods):
    """The kit on this machine.

    Args:
        cli: the ``sato-agent`` program (found on PATH), or a list that starts it.
        home: the agent's folder (``SATO_AGENT_HOME``). None leaves it as the environment has it,
            which by default is ``~/.sato-agent``.
        env: extra environment variables for the kit, such as an RPC address.
        timeout: seconds one run may take.

    Every command has a method (``agent.status()``, ``agent.research_market()``), and ``run`` takes
    any command by name. Arguments are the command line's own, one string each::

        agent.run("price", "--from=USDC", "--to=ETH", "--amount=5")

    A value that comes from a model or another person belongs after ``--`` (a word) or after the
    ``=`` of one option, so that it can never be read as another option.
    """

    def __init__(
        self,
        cli: str | os.PathLike[str] | Sequence[str] = "sato-agent",
        home: str | os.PathLike[str] | None = None,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> None:
        self._cli = cli
        self._home = home
        self._env = dict(env) if env is not None else None
        self.timeout = timeout

    def __repr__(self) -> str:  # never shows the environment
        return f"SatoAgent(cli={self._cli!r}, home={self._home!r})"

    def command_line(self, command: str, *args: str) -> list[str]:
        """The exact list of arguments ``run`` starts. ``--json`` comes right after the command."""
        words = command.split()
        # A command word that began with a dash, above all "--", could turn JSON mode off.
        if not words or not all(_WORD.fullmatch(word) for word in words):
            raise ValueError("command is one or more plain words, such as 'status' or 'research market'")
        if not all(isinstance(arg, str) for arg in args):
            raise TypeError("every argument must be a string, such as '12.5'")
        return [*resolve_cli(self._cli), *words, "--json", *args]

    def run(self, command: str, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """Runs one command and returns its JSON document.

        Raises:
            UsageError, Refused, Unconfirmed, NeedsOwner, KitError: see ``sato_agent.errors``.
        """
        argv = self.command_line(command, *args)
        limit = self.timeout if timeout is None else timeout
        timed_out = False
        try:
            done = subprocess.run(
                argv,
                shell=False,
                capture_output=True,
                stdin=subprocess.DEVNULL,
                env=build_env(self._home, self._env),
                timeout=limit,
                check=False,
            )
        except subprocess.TimeoutExpired:
            timed_out = True
        except OSError as error:
            raise NotStarted(
                f"sato-agent could not be started ({type(error).__name__}). Is it installed and on PATH? "
                "Nothing ran."
            ) from None
        if timed_out:
            # Raised outside the handler, so that the traceback does not carry the arguments.
            raise CliTimeout(
                f"sato-agent {command}: stopped after {limit:g} s. What it did is not known. A read can "
                "be run again; after a command that can spend, look at `history` first."
            )
        return check(_document(done.stdout), done.returncode, command)


def _document(stdout: bytes) -> dict[str, Any] | None:
    try:
        parsed = json.loads(stdout.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None
