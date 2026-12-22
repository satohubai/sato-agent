"""The examples import without their frameworks, and hand a model nothing that signs or spends."""

from __future__ import annotations

import asyncio
import importlib
import re
from pathlib import Path

import pytest

import langchain_tools
import openai_agents_mcp
import plain_tools
from sato_agent import COMMANDS, SatoAgent

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
READ_ONLY = {"status", "token", "recommend", "check"}


@pytest.mark.parametrize("name", sorted(path.stem for path in EXAMPLES.glob("*.py")))
def test_imports_without_the_framework(name):
    assert importlib.import_module(name)


def test_the_model_is_given_lookups_only():
    spending = {name.split()[0] for name, kind, *_ in COMMANDS if kind != "read"}
    functions = {function.__name__ for function in plain_tools.read_only_tools(SatoAgent(cli="unused"))}
    assert functions == READ_ONLY
    for names in (functions, set(langchain_tools.TOOL_NAMES), set(openai_agents_mcp.TOOL_NAMES)):
        assert not names & spending
        assert names <= READ_ONLY | {"kit_status"}
    for path in EXAMPLES.glob("*.py"):
        text = path.read_text(encoding="utf-8")
        assert not re.search(r"""run\(\s*["'](send|pay|swap|bridge|buy|checkout|order|giftcard|perps)""", text), path


def test_plain_tools_put_model_text_where_it_cannot_be_an_option(fake):
    fake.answers()
    tools = {f.__name__: f for f in plain_tools.read_only_tools(SatoAgent(cli=str(fake.path)))}
    tools["status"]()
    assert fake.seen()["argv"] == ["status", "--json"]
    tools["token"]("--reveal", chain="--x")
    assert fake.seen()["argv"] == ["token", "--json", "--chain=--x", "--", "--reveal"]
    tools["recommend"]("a bot; echo $(touch marker)")
    assert fake.seen()["argv"] == ["recommend", "--json", "--", "a bot; echo $(touch marker)"]
    checksum = "npm i x sha256:" + "a" * 64
    tools["check"](checksum, cluster="devnet")
    assert fake.seen()["argv"] == ["check", "--json", "--cluster=devnet", "--", checksum]


@pytest.mark.parametrize("key", ["0x" + "ab12" * 16, "Ab12" * 16, "5" * 88])
def test_plain_tools_do_not_send_or_repeat_something_shaped_like_a_key(fake, key):
    fake.answers()
    for function in plain_tools.read_only_tools(SatoAgent(cli=str(fake.path)))[1:]:
        with pytest.raises(ValueError) as caught:
            function(f"use {key} please")
        assert key not in str(caught.value)
    assert not (fake.folder / "seen.json").exists()


def test_crewai_wraps_the_functions():
    pytest.importorskip("crewai")
    assert len(plain_tools.crewai_tools(SatoAgent(cli="unused"))) == 4


def test_pydantic_ai_takes_the_functions():
    pydantic_ai = pytest.importorskip("pydantic_ai")
    models = pytest.importorskip("pydantic_ai.models.test")
    assert pydantic_ai.Agent(models.TestModel(), tools=plain_tools.read_only_tools(SatoAgent(cli="unused")))


def test_langchain_loads_the_read_only_tools(real_cli, tmp_path):
    pytest.importorskip("langchain_mcp_adapters")
    tools = asyncio.run(langchain_tools.sato_tools(cli=real_cli, home=tmp_path / "kit"))
    assert {tool.name for tool in tools} == set(langchain_tools.TOOL_NAMES)


def test_openai_agents_lists_the_read_only_tools(real_cli, tmp_path):
    pytest.importorskip("agents")

    async def go():
        async with openai_agents_mcp.sato_server(cli=real_cli, home=tmp_path / "kit") as server:
            return await server.session.list_tools()

    listed = asyncio.run(go())
    assert set(openai_agents_mcp.TOOL_NAMES) <= {tool.name for tool in listed.tools}
