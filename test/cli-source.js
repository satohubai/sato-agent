// The text of the commands, for the tests that read it: every file bin/sato-agent.js loads a command from (src/cli/), as one
// `async function main(` with every `case` in it, in the order below. A file in src/cli/ that is not on the list fails the test that asks.

import { readFileSync, readdirSync } from "node:fs";

const dir = new URL("../src/cli/", import.meta.url);
const WITH_COMMANDS = ["trading.js", "lookup.js", "light.js", "payments.js", "identity.js", "owner.js", "look.js", "settings.js", "perps.js", "doctor.js", "mcp.js", "stop.js", "hub.js", "wallet.js", "../overview/cli.js", "sell.js", "exchange.js", "extend.js", "../notify/cli.js", "../report/cli.js", "../fund/cli.js", "jobs.js", "../automation/cli.js", "practice.js"];
const WITHOUT = ["io.js", "policy-text.js", "sign.js", "usage.js"];

export function cliSource() {
  const unknown = readdirSync(dir).filter((f) => ![...WITH_COMMANDS, ...WITHOUT].includes(f));
  if (unknown.length) throw new Error(`src/cli/ has a file test/cli-source.js does not know: ${unknown.join(", ")}`);
  const cases = WITH_COMMANDS.map((f) => {
    const text = readFileSync(new URL(f, dir), "utf8");
    const from = text.indexOf("\n", text.indexOf("switch (command) {")) + 1;
    return text.slice(from, text.lastIndexOf("\n  }\n}"));
  });
  return `async function main(command, args) {\n  switch (command) {\n${cases.join("\n")}\n  }\n}\n`;
}
