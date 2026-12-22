// Child process for the authority tests: one client of the authority in this kit home. Arguments: one JSON object
// `{ action, job_id, usd, at, crash }`. It waits until `at` (so that several start together), acts, prints the answer as JSON,
// and with `crash` kills itself without any cleanup.
import { createAuthority } from "../src/authority/index.js";

const { action = "reserve", job_id, usd = 60, at = 0, crash = false, client = "cli" } = JSON.parse(process.argv[2]);
const authority = createAuthority();
while (Date.now() < at) await new Promise((r) => setTimeout(r, 1));

let answer;
if (action === "reserve") answer = authority.reserve({ job_id, client, terms: { operation: "send", chain: "base", asset: "USDC", usd, payee: "0xabc" } });
else if (action === "dispatch") answer = authority.dispatch(job_id);
else answer = authority.get(job_id);
process.stdout.write(JSON.stringify(answer), () => (crash ? process.kill(process.pid, "SIGKILL") : process.exit(0)));
