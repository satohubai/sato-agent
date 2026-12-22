"""A fake ``sato-agent``: a small executable that says what a test told it to say."""

from __future__ import annotations

import json
import os
import shutil
import stat
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]

FAKE = '''#!{python}
import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
plan = json.load(open(os.path.join(here, "plan.json")))
seen = {{"argv": sys.argv[1:], "home": os.environ.get("SATO_AGENT_HOME"), "extra": os.environ.get("FAKE_EXTRA"),
        "stdin": sys.stdin.read()}}
json.dump(seen, open(os.path.join(here, "seen.json"), "w"))
time.sleep(plan["sleep"])
sys.stderr.write(plan["stderr"])
sys.stdout.write(plan["stdout"])
sys.stdout.flush()
sys.exit(plan["exit"])
'''


class Fake:
    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.path = folder / "sato-agent"
        self.path.write_text(FAKE.format(python=sys.executable), encoding="utf-8")
        self.path.chmod(self.path.stat().st_mode | stat.S_IXUSR)
        self.says()

    def says(self, stdout: str = "", *, exit: int = 0, stderr: str = "", sleep: float = 0) -> None:
        plan = {"stdout": stdout, "exit": exit, "stderr": stderr, "sleep": sleep}
        (self.folder / "plan.json").write_text(json.dumps(plan), encoding="utf-8")

    def answers(self, fields: dict | None = None, *, exit: int = 0, result: str = "ok", ok: bool | None = None,
                error: dict | None = None, next: dict | None = None, **more: object) -> dict:
        """Says one document in the shape of src/machine.js, and returns it."""
        document = {
            **(fields or {}),
            "sato_agent": {
                "schema": 1,
                "version": "0.0.0-fake",
                "command": "status",
                "ok": result == "ok" if ok is None else ok,
                "result": result,
                "exit_code": exit,
                "error": error,
                "next": next,
            },
        }
        self.says(json.dumps(document, indent=2) + "\n", exit=exit, **more)  # type: ignore[arg-type]
        return document

    def seen(self) -> dict:
        return json.loads((self.folder / "seen.json").read_text(encoding="utf-8"))


@pytest.fixture
def fake(tmp_path: Path) -> Fake:
    if os.name == "nt":
        pytest.skip("the fake executable is a script with a shebang line")
    return Fake(tmp_path)


@pytest.fixture
def real_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """The kit in this repository, with an empty folder. Only commands that use no network are run on it."""
    node = shutil.which("node")
    if node is None or not (REPO / "node_modules" / "viem").exists():
        pytest.skip("needs node and the kit's dependencies (npm ci at the repository root)")
    for name in [name for name in os.environ if name.startswith("SATO_AGENT_")]:
        monkeypatch.delenv(name)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("SATO_AGENT_HOME", str(tmp_path / "home" / "kit"))
    # A kit that can use the operating system's keychain must not do so from a test.
    monkeypatch.setenv("SATO_AGENT_KEYSTORE", "file")
    return [node, str(REPO / "bin" / "sato-agent.js")]
