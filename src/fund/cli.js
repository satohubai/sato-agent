// `sato-agent fund [--chain <c>] [--asset usdc|native] [--amount <n>] [--no-qr] [--json]`

import { flags, out } from "../cli/io.js";
import { encodeQr, qrText } from "./qr.js";
import { fundRequest } from "./request.js";

export function fundText(r, { qr = true, colour = false } = {}) {
  const contract = r.token_contract ?? r.mint;
  const lines = [
    `Fund this agent with ${r.amount ? `${r.amount} ` : ""}${r.symbol} on ${r.network}`,
    "",
    `Address:  ${r.address}`,
    `Network:  ${r.network}${r.chain_id ? ` (chain id ${r.chain_id})` : ""}`,
    `Asset:    ${r.symbol}${contract ? `, ${r.token_contract ? "token contract" : "mint"} ${contract}` : ", the chain's own coin"}`,
    `Link:     ${r.uri}`,
    "",
    ...r.warnings.map((w) => `! ${w}`),
  ];
  if (qr) lines.push("", "QR code of the link (check the address in your wallet against the one above before you send):", qrText(encodeQr(r.uri).modules, { colour }));
  return lines.join("\n");
}

async function fund() {
  const r = fundRequest({ chain: flags.chain, asset: flags.asset, amount: flags.amount ?? null });
  const colour = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
  return out(flags.json ? "" : fundText(r, { qr: !flags["no-qr"], colour }), r);
}

export async function main(command) {
  switch (command) {
    case "fund": {
      return fund();
    }
  }
}
