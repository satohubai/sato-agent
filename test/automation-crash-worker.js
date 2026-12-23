// Not a test: a `run-due` that is killed in the middle of a command, for test/automation-cli.test.js. The clock is the argument.

import { runDue } from "../src/automation/runner.js";

await runDue({
  clock: () => Number(process.argv[2]),
  io: {
    price: async () => 2500,
    run: async (_command, { dryRun = false } = {}) => {
      if (dryRun) return { exit: 0, doc: { dry_run: true, usd: 1 }, timedOut: false };
      process.kill(process.pid, "SIGKILL");
      return new Promise(() => {});
    },
  },
});
