// Flags only the "Sato Hub data" commands take, and the commands that take each. bin/sato-agent.js refuses one anywhere else, as it
// refuses a flag that does not exist. This file imports nothing: the entry point reads it for every command.
export const HUB_FLAGS = Object.freeze({ category: ["search"], limit: ["search", "skills", "find-service", "jobs", "exchange"], offset: ["search"], "max-price": ["find-service"], "no-save": ["changes"], "fail-on": ["preflight"] });
