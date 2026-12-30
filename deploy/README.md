# Running Sato Agent in a container or on a host

Sato Agent is a command-line program. It does one command and stops. It is not a web server: nothing
listens on a port. "Always on" means the machine that your agent runs on stays on, and the agent runs
the kit when it needs it.

## What you need

A machine with Docker and Docker Compose. Without Docker, install the kit with Node as the main
[README](../README.md) says.

All commands below are run from the repository folder.

## Start

```sh
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml run --rm kit init      # makes the wallet, or shows the one there
docker compose -f deploy/compose.yaml run --rm kit status    # limits, spends, what is unfinished
docker compose -f deploy/compose.yaml run --rm kit doctor
```

Any kit command goes after `kit`. Your limits work the same way as outside a container: set them once,
and the agent acts inside them.

The image uses Node 20.18, the kit's stated minimum. For a newer Node:
`NODE_VERSION=22 docker compose -f deploy/compose.yaml build`.

## Where the wallet is

In the Docker volume `sato-agent-data`, mounted in the container at `/data`. The image holds no wallet
and no key.

A container has no operating-system keychain, so the wallet's private keys are kept in a file,
`/data/wallet.json`, that only the container's user can read. Anyone who can run Docker on that machine
can read it too. The wallet needs the keys to sign; the risk is sending them to someone else.

Removing the container keeps the wallet. **Removing the volume deletes the wallet**
(`docker volume rm`, `docker compose down -v`, or a `docker system prune` that includes volumes). Back
up first.

One volume is one wallet. For a second agent on the same machine, give it its own:
`SATO_AGENT_VOLUME=sato-second docker compose -f deploy/compose.yaml run --rm kit init`.

## Back up

The backup holds both private keys. Keep it off the machine, somewhere only you can read.

```sh
# 1. Write the backup inside the volume. No key is printed.
docker compose -f deploy/compose.yaml run --rm kit backup --to /data/backup.txt

# 2. Copy it out. With SATO_AGENT_VOLUME set, put that name in place of sato-agent-data.
docker create --name sato-copy -v sato-agent-data:/data sato-agent:local
docker cp sato-copy:/data/backup.txt ./sato-backup.txt
docker rm sato-copy

# 3. Remove the copy that stayed in the volume.
docker compose -f deploy/compose.yaml run --rm --entrypoint rm kit /data/backup.txt
```

Then move `sato-backup.txt` off the machine. Do not leave it in the repository folder.

If `sato-agent help` in your version does not list `backup --to`, run
`docker compose -f deploy/compose.yaml run --rm kit backup --reveal` in your own terminal instead. It
prints the keys on the screen; copy them to where you keep them, and clear the screen.

To put a wallet back into a new, empty volume:

```sh
docker compose -f deploy/compose.yaml run --rm -T kit restore < /path/to/sato-backup.txt
```

The restored wallet can spend right away. A new folder starts with no limits and no record of past
spending, so if you had set limits, set them again with `sato-agent policy set`.

## The local MCP server

`sato-agent mcp` offers read tools and action tools. An action asks you first until you automate it, and
`sato-agent mcp actions off` leaves only the read tools (see [docs/mcp.md](../docs/mcp.md)). Build the
image first, then give your MCP host this command (with the full path to the file):

```json
{
  "mcpServers": {
    "sato-agent": {
      "command": "docker",
      "args": ["compose", "-f", "/path/to/sato-agent/deploy/compose.yaml", "run", "--rm", "-T", "mcp"]
    }
  }
}
```

## Automation: keeping your rules running

A rule made with `sato-agent auto add` runs only when something runs the kit. Use one of these, not two.
[docs/automation.md](../docs/automation.md) explains the rules themselves.

**Docker Compose.** The `auto` service looks at the rules once a minute, or as often as your fastest rule needs, and starts again after a reboot:

```sh
docker compose -f deploy/compose.yaml run --rm kit auto add recurring --do balance --schedule "every 1h"
docker compose -f deploy/compose.yaml --profile auto up -d auto
docker compose -f deploy/compose.yaml logs -f auto     # what ran
docker compose -f deploy/compose.yaml stop auto        # stops the looking; the rules stay
```

Do not run `auto run-due` in a second container beside it: two containers cannot tell whether the other
one's process is alive.

**cron.** On a machine that is always on, one line looks every minute. A run more than 15 minutes late is
recorded as missed, so do not call it less often than every 15 minutes if you want every run.

```cron
* * * * * /usr/local/bin/sato-agent auto run-due >> "$HOME/sato-auto.log" 2>&1
```

cron starts with a short `PATH`: write the full path `which sato-agent` shows, and set
`SATO_AGENT_HOME` on the line if your wallet is not in the usual folder.

**systemd.** Save as `/etc/systemd/system/sato-agent-auto.service`, with your own user and paths:

```ini
[Unit]
Description=Sato Agent automation
After=network-online.target
Wants=network-online.target

[Service]
User=agent
Environment=SATO_AGENT_HOME=/home/agent/.sato-agent
ExecStart=/usr/local/bin/sato-agent auto daemon
Restart=always
RestartSec=60
# On stop, the run in progress is allowed to finish.
KillMode=mixed
TimeoutStopSec=660

[Install]
WantedBy=multi-user.target
```

Then `sudo systemctl enable --now sato-agent-auto`, and `journalctl -u sato-agent-auto -f` to watch.

To stop money moving, use `sato-agent stop`: the service keeps looking and runs nothing.

## Your own RPC addresses

Set them in your shell before the command, for example `SATO_AGENT_BASE_RPC` or
`SATO_AGENT_SOLANA_RPC`. Compose passes them in. An RPC address can carry a key, so do not write it in
`compose.yaml` or the Dockerfile.

## Where to run it

**A computer at home.** Use the steps above. Keep the machine on if the agent is to act while you are
away.

**A VPS.** The same steps. No port has to be opened for the kit. Whoever controls the server, including
its provider, can read the volume, so hold only what you are ready to have on that server.

**A Grok Bot computer.** The Bot computer is already on. Follow "On a Grok Bot" in the main
README, which needs no Docker. If you use Docker there, first check that `docker --version` works. Every
Bot in your account shares that one computer, so every one of them can read the wallet file.

## Your agent in the same image

The kit runs where your agent runs. To put both in one image, build on this one:

```dockerfile
FROM sato-agent:local
USER root
# ... install your agent here
USER node
ENTRYPOINT ["your-agent"]
CMD []
```

The wallet stays at `/data`. The Python package in [`python/`](../python/README.md) drives the kit from a
Python agent.

## Fly.io

These are notes, not a tested setup.

- Use an image that runs your agent (above). The kit alone runs one command and stops, so there would be
  nothing to keep running.
- Make a volume, then mount it in `fly.toml`:

  ```toml
  [mounts]
    source = "sato_data"
    destination = "/data"
  ```

- `SATO_AGENT_HOME=/data` is already set in the image.
- If `doctor` cannot write to `/data`, the new volume belongs to root. Give it to the image's user once:
  `fly ssh console -C "chown node:node /data"`.
- Run one Machine for one wallet. A second Machine has its own volume, so it would be a second wallet.
- Put RPC addresses that carry a key in `fly secrets`, not in `fly.toml`.
- A public web address is not needed for the kit.

## Railway

These are notes, not a tested setup.

- Use an image that runs your agent (above).
- To build this repository's image, set the variable `RAILWAY_DOCKERFILE_PATH=deploy/Dockerfile`.
- Add a volume to the service with the mount path `/data`.
- Railway mounts volumes as root. Its documented setting for an image that runs as another user is
  `RAILWAY_RUN_UID=0`, which runs the kit as root inside the container.
- If Railway's build rejects the `VOLUME` line, remove that line: Railway's own volume does the job.
- Keep one replica: a volume belongs to one service instance.
- Put RPC addresses that carry a key in the service's variables.
