// `doctor`: what could stop this agent, without a network call.

import { doctorLines, doctorReport } from "../doctor.js";
import { signerLines } from "../signer-lines.js";
import { describeSigners } from "../signers/sign.js";
import { clean } from "../text.js";
import { out } from "./io.js";

export async function main(command, args) {
  switch (command) {
    case "doctor": {
      // src/doctor.js: no network call, no record changed, the wallet file read only for its two addresses, no key printed.
      const r = doctorReport();
      // The addresses doctor just read: nothing is opened again and no signer is asked anything over a network.
      r.signers = await describeSigners({ evm: r.evm_address, svm: r.solana_address, keyStore: r.key_store, status: r.key_store_ok === false ? "unavailable" : "ready" });
      return out([...doctorLines(r).map((l) => clean(l, 600)), ...signerLines(r.signers)].join("\n"), r);
    }
  }
}
