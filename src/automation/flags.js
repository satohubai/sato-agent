// The command-line options automation adds, and which commands take them (bin/sato-agent.js refuses them anywhere else).

const STRINGS = ["do", "schedule", "missed", "above", "below", "price", "balance", "slug", "cooldown", "trigger", "min-price", "weights", "drift", "max-swaps", "keep-gas", "max-usd-per-run", "max-usd-per-day", "max-runs", "max-failures", "expires", "url"];
const BOOLEANS = ["changes", "repeat", "once"];

export const AUTO_OPTIONS = Object.freeze({
  ...Object.fromEntries(STRINGS.map((f) => [f, { type: "string" }])),
  ...Object.fromEntries(BOOLEANS.map((f) => [f, { type: "boolean" }])),
  "min-out": { type: "string" },
});

export const AUTO_FLAGS = Object.freeze({
  ...Object.fromEntries([...STRINGS, ...BOOLEANS].map((f) => [f, ["auto"]])),
  "max-price": ["find-service", "auto"],
  "min-out": ["swap"],
});
