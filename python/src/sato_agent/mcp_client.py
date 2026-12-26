"""A client for ``sato-agent mcp``, the kit's local MCP server, over standard input and output.

Needs the official ``mcp`` package, an optional extra of this one (``[mcp]``). It works with
versions 1 and 2 of that SDK.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Mapping, Sequence
from contextlib import AsyncExitStack
from typing import Any, TextIO

from .client import resolve_cli
from .errors import BadOutput, CliTimeout, NotStarted, check

#: Seconds one call may take. The server itself stops its slowest tool after 120 s.
DEFAULT_MCP_TIMEOUT = 150.0


def mcp_env(
    home: str | os.PathLike[str] | None = None, env: Mapping[str, str] | None = None
) -> dict[str, str]:
    """What the server is given on top of the SDK's small default environment (PATH, HOME and so on).

    Only the kit's own ``SATO_AGENT_*`` variables are passed on, then ``env``, then ``home``: an API
    key your agent framework uses has no business in the kit's process.
    """
    passed = {name: value for name, value in os.environ.items() if name.startswith("SATO_AGENT_")}
    passed.update(env or {})
    if home is not None:
        passed["SATO_AGENT_HOME"] = os.fspath(home)
    return passed


def server_params(
    cli: str | os.PathLike[str] | Sequence[str] = "sato-agent",
    home: str | os.PathLike[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """``command``, ``args`` and ``env`` that start the server, for any MCP client."""
    command, *rest = resolve_cli(cli)
    return {"command": command, "args": [*rest, "mcp"], "env": mcp_env(home, env)}


class SatoAgentMCP:
    """``sato-agent mcp`` as an async context manager::

        async with SatoAgentMCP() as kit:
            tools = await kit.list_tools()
            answer = await kit.call_tool("recommend", {"goal": "a research agent on Base"})

    ``call_tool`` returns the same JSON document as the command line and raises the same exceptions.
    The server offers read tools by default. Its action tools can spend, and they are off until the
    owner turns them on with ``sato-agent mcp actions on``; no tool raises a limit.
    """

    def __init__(
        self,
        cli: str | os.PathLike[str] | Sequence[str] = "sato-agent",
        home: str | os.PathLike[str] | None = None,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float = DEFAULT_MCP_TIMEOUT,
        errlog: TextIO | None = None,
    ) -> None:
        self._cli = cli
        self._home = home
        self._env = dict(env) if env is not None else None
        self._errlog = errlog
        self._stack: AsyncExitStack | None = None
        self._session: Any = None
        self.timeout = timeout

    async def __aenter__(self) -> SatoAgentMCP:
        try:
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
        except ImportError:
            raise ImportError(
                "SatoAgentMCP needs the official MCP SDK: install this package with its [mcp] extra."
            ) from None

        parameters = StdioServerParameters(**server_params(self._cli, self._home, self._env))
        stack = AsyncExitStack()
        failure: BaseException | None = None
        try:
            extra = {} if self._errlog is None else {"errlog": self._errlog}
            read, write = await stack.enter_async_context(stdio_client(parameters, **extra))
            session = await stack.enter_async_context(ClientSession(read, write))
            await asyncio.wait_for(session.initialize(), self.timeout)
        except BaseException as error:  # close what was opened, then say what happened
            failure = error
        if failure is not None:
            try:
                await stack.aclose()
            except Exception:  # the SDK's own complaint about a server that never started
                pass
            if isinstance(failure, (KeyboardInterrupt, SystemExit, asyncio.CancelledError)):
                raise failure
            raise NotStarted(
                f"`sato-agent mcp` did not start ({type(failure).__name__}). Is the kit installed, and is "
                "it a version that has `mcp`?"
            ) from None
        self._stack, self._session = stack, session
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        stack, self._stack, self._session = self._stack, None, None
        if stack is not None:
            # Closed without the block's exception: the SDK's task group would wrap it in a group,
            # and `except Refused` around this block would no longer match.
            await stack.aclose()

    def _open(self) -> Any:
        if self._session is None:
            raise RuntimeError("use SatoAgentMCP inside `async with`")
        return self._session

    async def list_tools(self) -> list[dict[str, Any]]:
        """The tools offered now: ``name``, ``title``, ``description`` and ``input_schema``."""
        listed = await asyncio.wait_for(self._open().list_tools(), self.timeout)
        return [
            {
                "name": tool.name,
                "title": getattr(tool, "title", None),
                "description": tool.description,
                "input_schema": _either(tool, "input_schema", "inputSchema"),
            }
            for tool in listed.tools
        ]

    async def call_tool(self, name: str, args: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """One call. Returns the kit's JSON document, or raises as ``SatoAgent.run`` does."""
        session = self._open()
        timed_out = False
        try:
            result = await asyncio.wait_for(session.call_tool(name, dict(args or {})), self.timeout)
        except asyncio.TimeoutError:
            timed_out = True
        if timed_out:
            raise CliTimeout(f"sato-agent mcp: no answer within {self.timeout:g} s.")
        document = _either(result, "structured_content", "structuredContent")
        head = document.get("sato_agent") if isinstance(document, dict) else None
        if not isinstance(head, dict) or not isinstance(head.get("exit_code"), int):
            raise BadOutput("sato-agent mcp: the answer held no document of the kit's")
        return check(document, head["exit_code"], head.get("command") or "mcp")


def _either(value: Any, new: str, old: str) -> Any:
    """A field of an SDK result, by its name in version 2 or in version 1."""
    return getattr(value, new) if hasattr(value, new) else getattr(value, old, None)
