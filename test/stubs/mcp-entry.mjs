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
  case "another command":
    console.log(answer("send"));
    break;
  default:
    console.log(answer(command));
}
