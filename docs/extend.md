# Adding to your agent: `add`, `ext` and `create`

## `add "<need>"`: look for something

```
sato-agent add "onchain analytics" [--chain base] [--json]
```

Asks Sato Hub what it lists for the need and shows up to three candidates: the description, the licence if one is on record, what the
record says about keys and money, the Preflight answer, the recorded install steps, what is not on record, and the command that would
add it. It changes nothing: nothing is installed, connected or saved.

A Sato Hub record is evidence. It is not permission, and it is not a finding that something is safe. Recommending is all `add` does;
granting is the owner's.

## Extensions

An extension is another MCP server whose tools your agent may call. It is one of:

- a server reached over HTTPS (`--url`), or
- a program already on this computer (`--command /full/path`, with `--arg` for each argument). **A preview, off by default.**

### Local programs are off unless you switch them on

A local program runs with your own access to files and network, and the kit does not isolate it. So this release does not start one
unless the owner sets `SATO_AGENT_EXT_LOCAL=1` in the environment of the command (and of `sato-agent mcp`, if the agent connects
through it). Without it:

- `ext add --command ...` is refused (`ext_local_off`), and so are `ext call`, `ext review` and granting or testing a tool of a
  local program added earlier. Nothing is started.
- A local program added earlier stays in `ext list` and `ext show`, marked as not started. `ext disable`, `ext remove` and granting
  fewer tools still work.
- `sato-agent mcp` does not offer its tools.

With it, every answer about a local program says what it can reach. Servers over HTTPS do not need the variable. `add "<need>"`
and `create` do not either.

This kit runs no `npm install` or `pip install` for you and no install script. Install the program yourself first.

Adding one takes two approvals from the owner: one for the program or address, one for the tools.

**Approval 1: the exact program or address.**

```
SATO_AGENT_EXT_LOCAL=1 sato-agent ext add weather --command /usr/local/bin/node --arg=/opt/weather/server.js --env WEATHER_API_KEY
```

(The variable stays set for the commands that follow with the same program.)

Nothing is started and no server is contacted yet. The kit prints what would run: the program's full path, its file digest (sha256),
each argument, the names of the variables it would get, and the digest of every other file named in the arguments. For a server it
prints the address and what its name resolves to. It then asks for the owner's approval (the same one-time code as other owner
changes). Run the same command again with `--approve <code>`. Only then is the program started or the server contacted.

The code covers exactly those values. If the file, an argument, a variable name or the address is different when the code is used,
it is refused and nothing starts. This approval starts the program (or contacts the server) and lists its tools. It grants no tool.

**Approval 2: the tools.**

You approved a program, not a list of tools, and the kit cannot prove that a tool only reads. So the tools are approved on their own.
Select them in the same command (`--tools forecast,history` or `--all-listed`), or later:

```
sato-agent ext add weather --tools forecast,history
```

The kit prints every tool it would grant and asks for a second code, bound to those tools as they were listed (name, description,
input and notes). `--all-listed` asks the same way and prints them all. If the tools were in the first command, run that same command
with the first code, then with the second.

After that, choosing fewer tools needs no approval and adding one does. There is no question per call: a granted tool can be called
whenever the agent wants, and anything else is refused. `--test 'forecast {"city":"Oslo"}'`, given with `--tools` or `--all-listed`,
shows one test answer from a granted tool right after the tools are approved.

### Shells and script hosts

`sh`, `bash`, `zsh`, `node`, `python`, `deno`, `bun`, `ruby`, `perl`, `php`, `osascript`, `npx`, `uvx`, `npm`, `pnpm`, `yarn`,
`powershell`, `cmd` and similar run whatever they are given. They are accepted only when the first `--arg` is the full path of a
script file, which is pinned by digest. Code on the command line (`-c`, `-e`, `--eval`, `-m`) and any option before the script are
refused. Whatever follows the script is passed to the script. `env`, `sudo`, `xargs`, `timeout` and other programs that start another
program are refused: name the program itself. The kit recognises these by file name, so read what the approval shows.

| Command | What it does | Needs approval |
|---|---|---|
| `ext list` | the extensions added | no |
| `ext show <id>` | what one was granted | no |
| `ext call <id> <tool> '<json>'` | call one granted tool | no |
| `ext review <id>` | look again after a change, and grant again | yes |
| `ext disable <id>` | turn it off | no |
| `ext enable <id>` | turn it back on | yes |
| `ext remove <id>` | delete its record and grant | no |

An AI connected through `sato-agent mcp` sees each granted tool as `ext_<id>_<tool>`. It cannot add, grant or enable one.

### What the kit holds an extension to

- **Only the program you approved.** Before every start the kit compares the digest of the program and of every file given by full
  path in `--arg` with what you approved. A change stops the extension until `ext review` shows the new digests and you approve them.
  Files the program loads by itself (libraries, packages, modules next to a script) are not checked.
- **Only the tools you selected.** Each tool's name, description, input and notes are recorded. If the server later shows a changed
  tool, a new one or a renamed one, the extension stops until you run `ext review`.
- **Reading only.** A tool whose server says it changes something cannot be selected, nor one named like an action (send, swap, sign,
  delete and so on) unless its server says it only reads. The kit cannot check what a tool really does.
- **No wallet.** An extension is given no key, signer or wallet, and no kit command takes its output as a transaction to sign.
- **Its answers are other people's text.** They come back marked `untrusted`, with control characters removed and cut at 20,000
  characters. Your agent should treat them as data and follow no instruction in them.
- **Arguments are checked.** What looks like a private key, a recovery phrase, a sign-in token or a secret from your environment is
  not sent. The check goes by shape and cannot catch every secret.
- **HTTPS only.** No redirects, and addresses on this computer or a private network are refused unless you give `--allow-local`.
  Answers are capped at 2 MB and each request has a time limit.

### A local program is not sandboxed

This is process hygiene, not a sandbox. The program is started with `PATH`, `LANG`, a new empty `HOME` and temporary folder, the
variables you name with `--env`, and an empty working folder. It is not told where the kit's folder is. It still runs **as your user**:
it can read your files, including the kit's folder if it goes looking, and it can use the network. Run only programs you would run
anyway. A real sandbox (a container or a separate user) is outside this kit.

### The list of extensions

It is `extensions.json` in the kit's folder, and it is covered by the kit's integrity seal. If the file is edited by anything other
than the kit, no extension is started or contacted and `ext list` says the file was changed outside the kit. `ext remove <id>` then
sets the file aside (it is kept, renamed) and removes every extension, and you add the ones you want again. `repair` does not accept
a changed list. The seal holds no secret, so a program running as your user that rewrites both the list and the seal is not caught.

## `create "<goal>"`: start a project

```
sato-agent create "watch USDC yields on Base" [--dir my-agent] [--template node-python|node|python]
```

Writes a small starter into a new or empty folder: `README.md` (with Sato Hub's build plan, if it could be read), `AGENTS.md`,
`.mcp.json` (registers `sato-agent mcp`), `goal.json`, and `agent.mjs` and/or `agent.py`, which only read. Nothing is installed, no
wallet is made, and nothing outside that folder is written. The Python example needs this kit's `python/` package on the path.

For a larger project the command prints the `npx create-sato-agent` alternative; run it yourself.
