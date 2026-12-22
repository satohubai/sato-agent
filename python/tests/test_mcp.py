"""``SatoAgentMCP`` against the real server of the kit in this repository. No tool that uses the network is called."""

from __future__ import annotations

import asyncio
import sys

import pytest

from conftest import REPO
from sato_agent import NotStarted, SatoAgentMCP, UsageError, server_params
from sato_agent.mcp_client import mcp_env


def test_only_the_kits_own_variables_are_passed_on(monkeypatch, tmp_path):
    monkeypatch.setenv("OPENAI_API_KEY", "not-for-the-kit")
    monkeypatch.setenv("SATO_AGENT_BASE_RPC", "https://rpc.invalid")
    passed = mcp_env(tmp_path, {"MINE": "1"})
    assert "OPENAI_API_KEY" not in passed
    assert passed["SATO_AGENT_BASE_RPC"] == "https://rpc.invalid"
    assert passed["MINE"] == "1"
    assert passed["SATO_AGENT_HOME"] == str(tmp_path)


def test_server_params_add_mcp_to_the_command():
    params = server_params([sys.executable, "kit.js"])
    assert params["command"] == sys.executable
    assert params["args"] == ["kit.js", "mcp"]


@pytest.fixture
def real_server(real_cli, tmp_path):
    pytest.importorskip("mcp")
    with open(tmp_path / "server.log", "w") as log:
        yield {"cli": real_cli, "home": tmp_path / "home" / "kit", "errlog": log}


def test_list_and_call(real_server):
    async def go():
        async with SatoAgentMCP(**real_server) as kit:
            return await kit.list_tools(), await kit.call_tool("kit_status")

    tools, status = asyncio.run(go())
    names = {tool["name"] for tool in tools}
    assert {"kit_status", "token", "recommend", "check"} <= names
    assert all(tool["input_schema"]["type"] == "object" for tool in tools)
    assert status["sato_agent"]["ok"] is True
    assert status["kit"]["name"] == "sato-agent"


def test_a_failed_call_raises_the_same_type_as_the_command_line(real_server):
    async def go():
        async with SatoAgentMCP(**real_server) as kit:
            await kit.call_tool("send_everything", {})

    # Caught outside the block, so it must not arrive wrapped in an exception group.
    with pytest.raises(UsageError) as caught:
        asyncio.run(go())
    assert caught.value.code == "unknown_tool"


def test_a_server_that_does_not_start(tmp_path):
    pytest.importorskip("mcp")

    async def go():
        with open(tmp_path / "server.log", "w") as log:
            async with SatoAgentMCP(cli=str(tmp_path / "nowhere"), errlog=log, timeout=10):
                pass

    with pytest.raises(NotStarted):
        asyncio.run(go())


def test_use_outside_the_block_is_an_error():
    with pytest.raises(RuntimeError):
        asyncio.run(SatoAgentMCP().list_tools())


def test_the_repository_layout_is_the_one_these_tests_expect():
    assert (REPO / "bin" / "sato-agent.js").exists()
