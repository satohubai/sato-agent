# sato-agent for Python

Use the [Sato Agent](https://github.com/satohubai/sato-agent) kit from a Python agent. This is not a
port: the kit is a Node program, and this package starts it. The wallet, the owner's limits and every
signature stay in the kit, so they work the same way from Python as from a terminal.

## Install

1. Install the kit first (Node 20.18 or newer). This package does not contain it.

   ```sh
   npm install -g --ignore-scripts sato-agent@0.8.1
   # Or from GitHub, pinned, in a folder of its own:
   #   npm install --ignore-scripts --prefix ~/.sato-agent-cli github:satohubai/sato-agent#v0.8.1
   ```

2. Install this package. It is on PyPI as `sato-agent`.

   ```sh
   python -m pip install sato-agent==0.8.1            # no dependencies
   python -m pip install "sato-agent[mcp]==0.8.1"     # adds the official MCP SDK, for SatoAgentMCP
   ```

Python 3.10 or newer.

## The command line

```python
from sato_agent import SatoAgent, Refused, Unconfirmed, NeedsOwner

agent = SatoAgent()   # "sato-agent" on PATH; after the GitHub install, cli="~/.sato-agent-cli/node_modules/.bin/sato-agent"
status = agent.status()
price = agent.price("--chain=base", "--from=USDC", "--to=ETH", "--amount=5")
```

Every command has a method (`agent.research_market()`, `agent.policy_show()`), and
`agent.run("research market")` does the same. Arguments are the command line's own, one string each. No
shell reads them. Each call returns the command's `--json` document as a `dict`.

A value that comes from a model or another person goes after `--` (a word) or after the `=` of one
option, so that it cannot be read as another option:

```python
agent.run("recommend", "--", goal)
```

`SatoAgent(home="/path/to/folder")` sets `SATO_AGENT_HOME` for a second agent. `env={...}` adds
variables, such as your own RPC address. `timeout=` is in seconds (300 by default).

On Windows, give `cli=["node", r"C:\path\to\sato-agent\bin\sato-agent.js"]`.

`restore` and `mcp` have no method. Run `restore` in a terminal; use `SatoAgentMCP` for the server.

### When it does not succeed

| Exception | Exit code | What it means |
|---|---|---|
| `KitError` | 1 | It did not finish. Also the base class of the ones below. |
| `UsageError` | 2 | Typed wrong. Nothing ran. |
| `Refused` | 3 | Not done. `.refused` lists the reasons. |
| `Unconfirmed` | 4 | The outcome is not known. **Do not send it again.** Look at `history` first. |
| `NeedsOwner` | 5 | The owner must approve this request first. |

`Unconfirmed` is also raised for a run that says `unknown` with another exit code, for a run stopped at
the time limit (`CliTimeout`) and for a run that printed nothing readable (`BadOutput`). `NotStarted`
means the program could not be started.

Each has `.payload` (the whole document), `.exit_code`, `.code` (the kit's short word) and `.next` (the
step the kit says comes next, and who takes it).

```python
try:
    agent.swap("--chain=base", "--from=USDC", "--to=ETH", "--amount=5")
except Unconfirmed:
    ...   # look before doing anything else
except NeedsOwner as error:
    tell_the_owner(error.next)
except Refused as error:
    print(error.refused)
```

The package adds no approval step of its own. What the owner's limits allow runs without a prompt.

## Pay an x402 endpoint with practice money

No funds needed: the seller is a small server in the same script, on your own computer, and the kit runs in
[practice mode](https://github.com/satohubai/sato-agent/blob/v0.8.1/docs/practice.md). Install the kit and the package
as above, save this as `pay_practice.py` and run `python pay_practice.py`.

```python
"""Pay an x402 endpoint from Python with play money: a test seller on this computer, the kit in practice mode."""

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from sato_agent import Refused, SatoAgent

USDC_ON_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"


def header(document):
    return base64.b64encode(json.dumps(document).encode()).decode()


class Seller(BaseHTTPRequestHandler):
    """Asks 0.01 USDC on Base, then serves. It checks nothing, so use it only for practice."""

    def do_GET(self):
        if "payment-signature" not in self.headers:
            offer = {
                "scheme": "exact",
                "network": "eip155:8453",
                "asset": USDC_ON_BASE,
                "amount": "10000",  # 0.01 USDC
                "payTo": "0x" + "1" * 40,
                "maxTimeoutSeconds": 60,
                "extra": {"name": "USD Coin", "version": "2"},
            }
            url = f"http://127.0.0.1:{self.server.server_port}{self.path}"
            required = {"x402Version": 2, "resource": {"url": url}, "accepts": [offer]}
            self.reply(402, "PAYMENT-REQUIRED", header(required), b"{}")
        else:
            paid = {"success": True, "network": "eip155:8453", "transaction": "0x" + "ab" * 32}
            self.reply(200, "PAYMENT-RESPONSE", header(paid), b'{"joke": "paid for"}')

    def reply(self, status, name, value, body):
        self.send_response(status)
        self.send_header(name, value)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Seller)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/joke"

agent = SatoAgent()  # "sato-agent" on PATH
agent.run("practice start", "--practice")

paid = agent.run("pay", "--practice", "--chain=base", "--max-price=0.05", "--", url)
print("paid:", json.dumps(paid, indent=2))

try:
    agent.run("pay", "--practice", "--chain=base", "--max-price=0.001", "--", url)
except Refused as error:
    print("refused:", [reason["rule"] for reason in error.refused])

server.shutdown()
```

The first call pays: `paid` is the command's `--json` document. Some of its fields, from a run with sato-agent 0.8.0:

```json
{ "status": 200, "usd": 0.01, "payment": "settled", "payment_basis": "the server's receipt",
  "delivery": "delivered", "body": "{\"joke\": \"paid for\"}", "practice": true }
```

The second call allows less than the seller asks, so it prints `refused: ['price_over_max']` and nothing is paid.

- Keep `--practice` on every call. In practice mode the kit does not pay a server on another computer (`practice_no_real_network`),
  and it never falls back to a real network.
- This seller checks no signature and settles nothing. It shows the buyer's side only.
- **Not tested here:** paying a real seller with real USDC. Look at the price first with `--dry-run`, without `--practice`.

## The local MCP server

```python
import asyncio
from sato_agent import SatoAgentMCP

async def main():
    async with SatoAgentMCP() as kit:
        tools = await kit.list_tools()
        answer = await kit.call_tool("recommend", {"goal": "a research agent on Base"})

asyncio.run(main())
```

The server offers read tools and the action tools, which can spend, from the start. An action asks for the owner's approval
until the owner automates it. `sato-agent mcp actions off` turns the action tools off; no tool raises a limit. `call_tool` returns the same
document as the command line and raises the same exceptions. The server gets the kit's own
`SATO_AGENT_*` variables, `env` and the SDK's short default environment, and no others, so your model
provider's key is not passed to it.

## Frameworks

In [`examples/`](https://github.com/satohubai/sato-agent/tree/v0.8.1/python/examples). Each hands a model lookups only, so none of them signs or spends.

| File | For |
|---|---|
| `langchain_tools.py` | LangChain and LangGraph tools from the MCP server (`langchain-mcp-adapters`) |
| `openai_agents_mcp.py` | OpenAI Agents SDK with the local MCP server (`openai-agents`) |
| `plain_tools.py` | Plain functions for Pydantic AI, CrewAI and others: `status`, `token`, `recommend`, `check` |

`status` in `plain_tools.py` shows the wallet's addresses, limits and recent spends to the model. Leave it
out if the model should not see them. The MCP server offers `kit_status` in its place, which shows none
of those.

Names and descriptions in an answer were written by other people. They are data, not instructions.

## Working on this package

```sh
pip install -e "./python[mcp,test]"
cd python && pytest
python scripts/gen_commands.py     # after a command of the kit is added or changed
```

The methods come from `sato-agent help --json` and are written to `src/sato_agent/_commands.py`; a test
fails when that file is out of date. Tests use a fake `sato-agent` and, for a few, the kit in this
repository with an empty temporary folder (`npm ci` first). Tests for a framework that is not installed
are skipped.
