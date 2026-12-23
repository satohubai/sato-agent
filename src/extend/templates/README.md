# My agent

Goal: {{goal}}

This folder is a starter. Its scripts only read: they ask the kit for its status and search Sato Hub. Nothing here holds a wallet,
a key or a limit. Those stay in the kit's own folder.

## Run it

You need the Sato Agent kit installed (`sato-agent help` answers).

{{run}}

If `sato-agent` is not on your PATH, set `SATO_AGENT_CLI` to the full path of the program, and put the same full path as
`command` in `.mcp.json`.

## Connect an AI

`.mcp.json` registers the kit's MCP server, which offers read tools. Claude Code reads that file from this folder. For another
client, copy the `sato-agent` entry into its MCP settings. `AGENTS.md` tells an AI how to use the kit's commands.

## Plan

{{plan}}

## A fuller project

The separate `create-sato-agent` package writes a larger project from a goal. This command downloads and runs it, so it is yours
to run:

```
{{alternative}}
```
