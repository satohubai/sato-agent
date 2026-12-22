"""Four read-only tools as plain Python functions, for CrewAI, Pydantic AI or any framework that
takes functions. None of them signs or spends: ``status``, ``token``, ``recommend`` and ``check``.

    # Pydantic AI
    from pydantic_ai import Agent
    from plain_tools import read_only_tools
    agent = Agent("<model>", tools=read_only_tools())

    # CrewAI
    from crewai import Agent
    from plain_tools import crewai_tools
    agent = Agent(role=..., goal=..., backstory=..., tools=crewai_tools())

``status`` shows the wallet's addresses, limits and recent spends to the model. Leave it out if the
model should not see them.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

from sato_agent import SatoAgent

# The shape of a private key (64 hex characters, or 64 bytes in base58 or base64). The kit's MCP
# server refuses such input; the command line does not look for it, so these functions do.
_KEY_SHAPED = re.compile(
    r"(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])"
    r"|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])"
    r"|[A-Za-z0-9+/]{86}==",
    re.IGNORECASE,
)
_CHECKSUM = re.compile(r"sha(?:256:[0-9a-f]{64}|(?:256|384|512)-[A-Za-z0-9+/]{43,88}={0,2})", re.IGNORECASE)


def _word(value: str, name: str) -> str:
    """A value the model wrote, refused (and not repeated) when it could be a key."""
    if not value or not value.strip():
        raise ValueError(f"{name} is empty")
    if _KEY_SHAPED.search(_CHECKSUM.sub(" checksum ", value)):
        raise ValueError(f"{name} holds something shaped like a private key. It was not sent anywhere.")
    return value


def read_only_tools(kit: SatoAgent | None = None) -> list[Callable[..., dict[str, Any]]]:
    """``status``, ``token``, ``recommend`` and ``check``, bound to ``kit``."""
    agent = kit or SatoAgent()

    def status() -> dict[str, Any]:
        """The owner's limits, what was spent in the last 24 hours, and what is unfinished."""
        return agent.run("status")

    def token(token: str, chain: str | None = None) -> dict[str, Any]:
        """What the chain and Sato Hub say about one token.

        Args:
            token: a 0x address, a Solana mint, or a link to the token.
            chain: the chain it is on, such as "base". Needed for a 0x address when the agent works
                on more than one chain.
        """
        options = [] if chain is None else [f"--chain={chain}"]
        # Values go after "=" or after "--", so none can be read as an option.
        return agent.run("token", *options, "--", _word(token, "token"))

    def recommend(goal: str, chain: str | None = None) -> dict[str, Any]:
        """Sato Hub's stack for something to build. Never put a key or a recovery phrase in it.

        Args:
            goal: what the agent should do, in plain words.
            chain: the chain to build on, by name.
        """
        options = [] if chain is None else [f"--chain={chain}"]
        return agent.run("recommend", *options, "--", _word(goal, "goal"))

    def check(install_command: str, cluster: str | None = None) -> dict[str, Any]:
        """What an install command does with keys and money. It is read, never run.

        Args:
            install_command: the command or MCP config. Leave out any key or token in it.
            cluster: "mainnet-beta" or "devnet", for Solana build receipts.
        """
        options = [] if cluster is None else [f"--cluster={cluster}"]
        return agent.run("check", *options, "--", _word(install_command, "install_command"))

    return [status, token, recommend, check]


def crewai_tools(kit: SatoAgent | None = None) -> list[Any]:
    """The same four functions wrapped with CrewAI's ``tool`` decorator. Needs ``crewai``."""
    from crewai.tools import tool

    return [tool(function.__name__)(function) for function in read_only_tools(kit)]
