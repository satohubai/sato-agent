"""The methods come from the kit's own table, and the real kit answers the way this package reads it.

These run the kit in this repository with an empty folder, and no command that uses the network.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys

import pytest

from conftest import REPO
from sato_agent import COMMANDS, Refused, SatoAgent, UsageError
from sato_agent._commands import CommandMethods


def test_the_generated_file_is_up_to_date(real_cli):
    script = REPO / "python" / "scripts" / "gen_commands.py"
    done = subprocess.run([sys.executable, str(script), "--check"], capture_output=True, text=True, timeout=120)
    assert done.returncode == 0, done.stderr


def test_every_command_has_a_method_except_those_that_cannot_be_driven():
    missing = [
        name for name, *_ in COMMANDS if not hasattr(CommandMethods, name.replace(" ", "_").replace("-", "_"))
    ]
    assert missing == ["restore", "mcp", "auto daemon"]


def test_the_real_kit_answers_status(real_cli):
    document = SatoAgent(cli=real_cli).status()
    assert document["sato_agent"]["ok"] is True
    assert document["wallet"] is None


def test_the_real_kit_names_a_typed_error(real_cli):
    with pytest.raises(UsageError) as caught:
        SatoAgent(cli=real_cli).run("nosuchcommand")
    assert caught.value.payload["sato_agent"]["exit_code"] == 2


def test_the_real_kit_never_gives_keys_to_this_package(real_cli):
    agent = SatoAgent(cli=real_cli)
    agent.init()  # a new wallet in this test's own folder
    with pytest.raises(Refused) as caught:
        agent.backup("--reveal")
    assert caught.value.code == "backup_keys_not_in_json"
    said = str(caught.value) + json.dumps(caught.value.payload)
    assert not re.search(r"0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{80,90}", said)
    assert agent.backup()["keys_in_json"] is False
