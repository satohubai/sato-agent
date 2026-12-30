// The command-line options automation adds, and which commands take them (bin/sato-agent.js refuses them anywhere else).

const STRINGS = ["do", "schedule", "missed", "above", "below", "price", "balance", "slug", "cooldown", "trigger", "min-price", "weights", "drift", "max-swaps", "keep-gas", "max-usd-per-run", "max-usd-per-day", "max-runs", "max-failures", "retry-wait", "max-rules", "every", "expires", "url"];
const BOOLEANS = ["changes", "repeat", "once"];

export const AUTO_OPTIONS = Object.freeze({
  ...Object.fromEntries(STRINGS.map((f) => [f, { type: "string" }])),
  ...Object.fromEntries(BOOLEANS.map((f) => [f, { type: "boolean" }])),
  "min-out": { type: "string" },
});

// `--price` is also `sell`'s and `--url` also `notify`'s and `ext`'s: bin/sato-agent.js gates those two where the others are.
const SHARED = ["price", "url"];

export const AUTO_FLAGS = Object.freeze({
  ...Object.fromEntries([...STRINGS, ...BOOLEANS].filter((f) => !SHARED.includes(f)).map((f) => [f, ["auto"]])),
  "max-price": ["find-service", "auto", "pay", "buy"], // on `pay`: the most one payment may cost (src/cli/payments.js)
  "min-out": ["swap"],
});
