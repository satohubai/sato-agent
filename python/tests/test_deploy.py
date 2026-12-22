"""The Dockerfile and compose file in ``deploy/``, read as text. No docker command is run."""

from __future__ import annotations

import json
import re

import pytest

from conftest import REPO

DEPLOY = REPO / "deploy"
KEY_SHAPED_NAME = re.compile(r"KEY|SECRET|TOKEN|PASSWORD|MNEMONIC|SEED|PRIVATE", re.IGNORECASE)
KEY_SHAPED_VALUE = re.compile(
    r"(?<![0-9a-zA-Z])(0x)?[0-9a-fA-F]{64}(?![0-9a-zA-Z])|[1-9A-HJ-NP-Za-km-z]{80,90}|[A-Za-z0-9+/]{86}==|\bsk-[A-Za-z0-9]{8,}"
)
#: Values that only choose a behaviour.
NOT_A_SECRET = {("SATO_AGENT_KEYSTORE", "file")}


def instructions() -> list[tuple[str, str]]:
    """The Dockerfile as (instruction, rest) pairs, with continued lines joined."""
    text = (DEPLOY / "Dockerfile").read_text(encoding="utf-8")
    lines = [line for line in text.splitlines() if not line.lstrip().startswith("#")]
    joined = re.sub(r"\\\n\s*", " ", "\n".join(lines))
    pairs = []
    for line in joined.splitlines():
        if line.strip():
            word, _, rest = line.strip().partition(" ")
            pairs.append((word.upper(), rest.strip()))
    return pairs


def of(word: str) -> list[str]:
    return [rest for instruction, rest in instructions() if instruction == word]


def assigned() -> list[tuple[str, str]]:
    """Every NAME=value of an ENV or ARG line."""
    pairs = []
    for rest in of("ENV") + of("ARG"):
        found = re.findall(r'([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|\S*)', rest)
        assert found, f"ENV and ARG lines are written NAME=value: {rest}"
        pairs += [(name, value.strip('"')) for name, value in found]
    return pairs


def test_no_env_or_arg_holds_something_like_a_key():
    for name, value in assigned():
        assert not KEY_SHAPED_VALUE.search(value), name
        if KEY_SHAPED_NAME.search(name):
            assert (name, value) in NOT_A_SECRET, name
    assert not KEY_SHAPED_VALUE.search((DEPLOY / "Dockerfile").read_text(encoding="utf-8"))


def test_the_container_runs_as_an_ordinary_user():
    users = of("USER")
    assert users and users[-1] not in ("root", "0")


def test_the_wallet_folder_is_a_volume():
    assert ("SATO_AGENT_HOME", "/data") in assigned()
    assert [json.loads(rest) for rest in of("VOLUME")] == [["/data"]]


def test_entry_point_and_default_command():
    assert json.loads(of("ENTRYPOINT")[-1]) == ["sato-agent"]
    assert json.loads(of("CMD")[-1]) == ["doctor"]


def test_dependencies_are_installed_without_scripts_or_dev_packages():
    install = [rest for rest in of("RUN") if "npm ci" in rest]
    assert len(install) == 1
    assert "--omit=dev" in install[0] and "--ignore-scripts" in install[0]


def test_every_published_file_is_copied_and_nothing_else():
    published = {entry.rstrip("/") for entry in json.loads((REPO / "package.json").read_text())["files"]}
    copied = set()
    for rest in of("COPY"):
        *sources, _target = rest.split()
        copied.update(sources)
    assert copied == published | {"package.json"}
    ignore = (DEPLOY / "Dockerfile.dockerignore").read_text(encoding="utf-8").splitlines()
    rules = [line for line in ignore if line and not line.startswith("#")]
    assert rules[0] == "*"
    assert {line[1:] for line in rules if line.startswith("!")} == copied


def test_the_default_node_version_is_the_kits_minimum():
    engines = json.loads((REPO / "package.json").read_text())["engines"]["node"]
    minimum = re.search(r"\d+(\.\d+)*", engines).group(0)
    assert ("NODE_VERSION", minimum) in assigned()
    assert f"NODE_VERSION: ${{NODE_VERSION:-{minimum}}}" in (DEPLOY / "compose.yaml").read_text(encoding="utf-8")


def test_compose_sets_no_value_for_anything_secret():
    text = (DEPLOY / "compose.yaml").read_text(encoding="utf-8")
    lines = [line.split(" #")[0] for line in text.splitlines() if not line.lstrip().startswith("#")]
    assert not KEY_SHAPED_VALUE.search("\n".join(lines))
    # Variables are passed through by name, so no list item or mapping gives an SATO_AGENT_ one a value.
    assert not [line for line in lines if re.search(r"SATO_AGENT_(?!VOLUME)\w+\s*[=:]", line)]
    assert not [line for line in lines if re.search(r"^\s*-?\s*\w*(KEY|SECRET|TOKEN|PASSWORD)\w*\s*[=:]\s*\S", line)]
    assert "env_file" not in text
    assert "ports:" not in text


def test_compose_has_a_named_volume_and_an_mcp_service():
    text = (DEPLOY / "compose.yaml").read_text(encoding="utf-8")
    assert re.search(r"^volumes:\n  sato-data:\n", text, re.MULTILINE)
    assert "- sato-data:/data" in text
    assert re.search(r'^  mcp:\n(    .*\n)*?    command: \["mcp"\]', text, re.MULTILINE)


def test_compose_parses_when_a_yaml_reader_is_here():
    yaml = pytest.importorskip("yaml")
    parsed = yaml.safe_load((DEPLOY / "compose.yaml").read_text(encoding="utf-8"))
    assert set(parsed["services"]) == {"kit", "mcp"}
    for service in parsed["services"].values():
        assert service["volumes"] == ["sato-data:/data"]
        assert "user" not in service  # nothing overrides the image's ordinary user
        assert all("=" not in entry for entry in service["environment"])
    assert "sato-data" in parsed["volumes"]
