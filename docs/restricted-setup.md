# Who can change the limits

Limits are optional. With none set, the agent can spend everything in its wallet, on every supported chain. A limit you set applies to every spend, but it is a setting, not a lock: whoever can run commands where the kit runs can change it. This page says what the kit does, where that stops, and how to set it up so the agent cannot change its own limits.

## What the kit does on its own

- **Every spend is checked against the limits you set** before anything is signed: per transaction, per 24 hours, trades per day, recipients, chains and modules.
- **Every change takes effect at once**, looser or tighter. `policy set` asks for no approval code.
- **A looser setting is logged as a raise.** The `raise_effective` alert (`docs/alerts.md`) tells you when one is made.
- **`sato-agent stop`** ends all spending at once.

## Where that stops

The kit cannot tell who types a command. If your agent can run shell commands as the same user that owns the agent's folder, it can run the owner's commands too:

- It can raise or remove a limit with `policy set`, and the change applies to its next spend.
- It can type an approval code that the kit printed, and it can complete the confirmation for `wallet use`.
- It can set environment switches such as `SATO_AGENT_EXT_LOCAL=1`.
- With the default key store, it can read the key file and sign without this kit.

So in that setup the limits stop mistakes and an agent that follows its rules. A raise is logged and alerted, but it does not wait for anyone. The limits do not stop an agent that was taken over and has a shell.

This is the same for any wallet software that runs as the same user as the agent. What changes it is where the agent runs, not a setting in the kit.

## A setup where the agent cannot change its limits

Give the agent the kit's tools, and nothing else on the machine that holds the wallet.

1. **Keep the wallet folder with you.** Run the kit as a user, or in a container, that the agent's own process cannot enter. `deploy/README.md` has a container setup with the wallet in its own volume.
2. **Set your limits yourself, in your own terminal.** None are set until you do. `policy set`, `mcp actions on|off`, `wallet use`, backups and restores are owner commands. Run them where the agent has no shell.
3. **Connect the agent through `sato-agent mcp` only.** The MCP server has no tool that approves anything, takes an approval code, raises a limit, widens what the agent may do, changes a module or the wallet, resumes a paused rule, or shows a key (`docs/mcp.md`, "What is never offered"). An agent that reaches the kit only this way cannot move your limits.
4. **Give the agent no shell on that machine or in that container**, and no file access to the wallet folder. An agent framework that can run commands needs to run them somewhere else.
5. **Turn on alerts** for `raise_effective`, so a change that lets the agent do more reaches you.

The MCP action tools are on from the start and ask for your approval until you automate them. `sato-agent mcp --read-only` serves the reading tools only.

## If the agent needs a shell

Some agents are built around a shell, and a Grok Bot talks to the kit through one. That works, with the limit above. To keep the exposure small:

- Fund the agent's wallet like a spending account: what you are willing to have it spend, topped up when needed. With a shell, this is the bound that a setting cannot move.
- Set limits if you want the agent held to them, and watch for `raise_effective`.
- Look at `sato-agent status` or `sato-agent policy show` to see the limits in force.
- Keep your backup somewhere the agent cannot read.
