// What `preflight` can check: each --kind and the argument of Sato Hub's check it is sent as. This file imports nothing.
export const KIND_ARG = Object.freeze({ skill: "skill", repo: "repo", package: "package", mcp: "endpoint", address: "address", token: "token", x402: "x402", erc8004: "agent" });
export const KINDS = Object.freeze(Object.keys(KIND_ARG));
