# Who can change the limits

You set the limits once. Inside them the agent acts without asking. This page says what keeps the agent inside them, where that stops, and how to set the kit up so the agent cannot change its own limits.

## What the kit does on its own

- **Every spend is checked against your limits** before anything is signed: per transaction, per 24 hours, trades per day, the chains and modules you chose.
- **A raise waits 24 hours.** A higher limit, a new module, bridges, automatic purchases and the action tools of `sato-agent mcp` all start a day after they are asked for. Tightening is at once.
- **A raise is visible.** `sato-agent status` lists every pending raise. Alerts (`docs/alerts.md`) send `raise_scheduled` when one is queued and `raise_effective` when its wait ends. `sato-agent policy cancel` cancels every raise still pending.
- **`sato-agent stop`** ends all spending at once.

## Where that stops

The kit cannot tell who types a command. If your agent can run shell commands as the same user that owns the agent's folder, it can run the owner's commands too:

- It can ask for a raise with `policy set`. The raise still waits 24 hours and still shows in `status` and in alerts, but no second person has to agree to it.
- It can type an approval code that the kit printed, and it can complete the confirmation for `wallet use`.
- It can set environment switches such as `SATO_AGENT_EXT_LOCAL=1`.
- With the default key store, it can read the key file and sign without this kit.

So in that setup the limits stop mistakes and an agent that follows its rules. They slow down and show a raise. They do not stop an agent that was taken over and has a shell.

This is the same for any wallet software that runs as the same user as the agent. What changes it is where the agent runs, not a setting in the kit.

## A setup where the agent cannot change its limits

Give the agent the kit's tools, and nothing else on the machine that holds the wallet.

1. **Keep the wallet folder with you.** Run the kit as a user, or in a container, that the agent's own process cannot enter. `deploy/README.md` has a container setup with the wallet in its own volume.
2. **Set the limits yourself, in your own terminal.** `policy set`, `mcp actions on`, `wallet use`, backups and restores are owner commands. Run them where the agent has no shell.
3. **Connect the agent through `sato-agent mcp` only.** The MCP server has no tool that approves anything, takes an approval code, raises a limit, widens what the agent may do, changes a module or the wallet, resumes a paused rule, or shows a key (`docs/mcp.md`, "What is never offered"). An agent that reaches the kit only this way can spend inside your limits and cannot move them.
4. **Give the agent no shell on that machine or in that container**, and no file access to the wallet folder. An agent framework that can run commands needs to run them somewhere else.
5. **Turn on alerts** for `raise_scheduled`, so a raise you did not ask for reaches you inside its 24 hours. `policy cancel` ends it.

With this setup the agent still works on its own inside the limits: no approval for each trade, no prompt for each payment.

## If the agent needs a shell

Some agents are built around a shell, and a Grok Bot talks to the kit through one. That works, with the limit above. To keep the exposure small:

- Fund the agent's wallet with what you are willing to have it spend, and top it up, instead of holding more there.
- Keep the limits low enough that a raise would be needed for real damage, and watch for `raise_scheduled`.
- Check `sato-agent status` for pending raises when you look in.
- Keep your backup somewhere the agent cannot read.
