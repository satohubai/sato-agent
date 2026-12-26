"""LangChain and LangGraph tools from ``sato-agent mcp``, the kit's local MCP server.

    pip install langchain-mcp-adapters
    tools = await sato_tools()
    agent = create_agent("<model>", tools)      # from langchain.agents
    # or bind them to any LangGraph node: ToolNode(tools)

Only lookups are passed to the model. The server's action tools are off until the owner turns them
on (``sato-agent mcp actions on``), and this example does not pass them on either way.
It offers no ``status`` command: ``kit_status`` is its own, and shows no address, balance or history.
The plain ``status`` command is in ``plain_tools.py``.
"""

from __future__ import annotations

import asyncio
import os
import sys
from collections.abc import Mapping, Sequence
from typing import Any

from sato_agent import server_params

#: The server's tools this recipe hands to a model.
TOOL_NAMES = ("kit_status", "token", "recommend", "check")


def connection(
    cli: str | os.PathLike[str] | Sequence[str] = "sato-agent",
    home: str | os.PathLike[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, dict[str, Any]]:
    """The entry ``MultiServerMCPClient`` takes."""
    return {"sato-agent": {**server_params(cli, home, env), "transport": "stdio"}}


async def sato_tools(
    cli: str | os.PathLike[str] | Sequence[str] = "sato-agent",
    home: str | os.PathLike[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> list[Any]:
    """The read-only tools as LangChain tools. Needs ``langchain-mcp-adapters``."""
    from langchain_mcp_adapters.client import MultiServerMCPClient

    client = MultiServerMCPClient(connection(cli, home, env))
    return [tool for tool in await client.get_tools() if tool.name in TOOL_NAMES]


async def _main(question: str) -> None:
    from langchain.agents import create_agent  # needs a model and its provider's key

    agent = create_agent(os.environ["SATO_EXAMPLE_MODEL"], await sato_tools())
    answer = await agent.ainvoke({"messages": question})
    print(answer["messages"][-1].content)


if __name__ == "__main__":
    asyncio.run(_main(" ".join(sys.argv[1:]) or "What could I use to build a research agent on Base?"))
