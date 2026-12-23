// `add`, `ext …` and `create` (src/extend/). No wallet is opened by any of them. The code of an extension is loaded only for them.

import { UsageError } from "../errors.js";
import { flags, out } from "./io.js";

function print(r) {
  if (flags.json || r.exit === 0) out(r.lines.join("\n"), r.json, { code: r.reason, message: r.json.error?.message });
  else console.error(r.lines.join("\n"));
  process.exitCode = r.exit;
}

const SUBCOMMANDS = "ext add <name> | ext list | ext show <id> | ext call <id> <tool> '<json>' | ext review <id> | ext disable|enable|remove <id>";
const CALL = "ext call <id> <tool> '<json>'";

const need = (value, usage) => {
  if (value === undefined) throw new UsageError(usage);
  return value;
};

export async function main(command, args) {
  switch (command) {
    case "add": {
      return print(await (await import("../extend/suggest.js")).suggest(args, flags));
    }
    case "ext": {
      const ops = await import("../extend/ops.js");
      const [sub, id, tool, json] = args;
      if (sub === "add") return print(await ops.add(need(id, "ext add <name> --url <https://…> or --command </full/path> [--arg=…] [--env NAME] [--tools a,b | --all-listed]"), flags));
      if (sub === "list") return print(await ops.list());
      if (sub === "show") return print(await ops.show(need(id, "ext show <id>")));
      if (sub === "call") return print(await ops.call(need(id, CALL), need(tool, CALL), json));
      if (sub === "review") return print(await ops.review(need(id, "ext review <id>"), flags));
      if (sub === "disable") return print(await ops.disable(need(id, "ext disable <id>")));
      if (sub === "enable") return print(await ops.enable(need(id, "ext enable <id>"), flags));
      if (sub === "remove") return print(await ops.remove(need(id, "ext remove <id>")));
      throw new UsageError(SUBCOMMANDS);
    }
    case "create": {
      return print(await (await import("../extend/create.js")).create(args, flags));
    }
  }
}
