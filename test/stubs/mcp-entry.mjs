// Test only: stands in for bin/sato-agent.js behind mcp-serve.mjs. What it does is the last word it is given. It writes "entry <pid>
// <argv as JSON>" to SATO_TEST_RUN_LOG first, so a test can see that a run began and that its process is gone.
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
appendFileSync(process.env.SATO_TEST_RUN_LOG, `entry ${process.pid} ${JSON.stringify(argv)}\n`);
const command = argv.slice(0, argv.indexOf("--json")).join(" ");
const answer = (name) => JSON.stringify({ sato_agent: { schema: 1, version: "0", command: name, ok: true, result: "ok", exit_code: 0, error: null, next: null }, value: null, argv });
switch (argv.at(-1)) {
  case "hang":
    setInterval(() => {}, 1000);
    break;
  case "flood": {
    const more = () => process.stdout.write("x".repeat(64 * 1024), more);
    more();
    break;
  }
  case "long text":
    console.log(JSON.stringify({ ...JSON.parse(answer(command)), long: "y".repeat(30_000) }));
    break;
  case "no document":
    console.log("plain text");
    console.error(["a", "secret", "on", "stderr"].join("-"));
    process.exitCode = 1;
    break;
  case "a refusal that repeats a key":
  case "an answer with an error that repeats a key": {
    const hex = "e5".repeat(32); // assembled here: nothing key-shaped is in a file
    const words = `the server said 0x${hex}`;
    const d = JSON.parse(answer(command));
    if (argv.at(-1).startsWith("a refusal")) d.sato_agent = { ...d.sato_agent, ok: false, result: "refused", exit_code: 3, error: { code: "refused", message: words } };
    console.log(JSON.stringify({ ...d, refused: [{ rule: "x", message: words }], receipts: [{ error: words, sha256: hex, evidence: { tx: `0x${hex}`, error: words } }], some_error: words }));
    break;
  }
  case "an option it does not have":
    console.log(JSON.stringify({ sato_agent: { ...JSON.parse(answer(command)).sato_agent, ok: false, result: "usage_error", exit_code: 2, error: { code: "usage", message: "try it with --skip-check" } }, message: "--chain is not known" }));
    break;
  case "another command":
    console.log(answer("send"));
    break;
  default:
    console.log(answer(command));
}
