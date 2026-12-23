"""A starting point that only reads: the kit's status, then what Sato Hub lists for the goal in goal.json.

It uses the sato_agent package from the python/ folder of the sato-agent repository (it is not on PyPI).
Run it:  python3 agent.py
"""

import json
import os
from pathlib import Path

from sato_agent import SatoAgent

goal = json.loads((Path(__file__).parent / "goal.json").read_text(encoding="utf-8"))["goal"]
cli = os.environ.get("SATO_AGENT_CLI", "sato-agent")
agent = SatoAgent(cli=["node", cli] if cli.endswith((".js", ".mjs", ".cjs")) else cli)

status = agent.status()
print("status:", status["sato_agent"]["result"])

found = agent.search("--limit=3", "--", goal)
print("search:", found["sato_agent"]["result"])
for resource in found.get("data", {}).get("resources", []):
    print(f"  {resource['slug']}  {resource['name']}")
