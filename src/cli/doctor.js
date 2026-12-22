// `doctor`: what could stop this agent, without a network call.

import { doctorLines, doctorReport } from "../doctor.js";
import { clean } from "../text.js";
import { out } from "./io.js";

export async function main(command, args) {
  switch (command) {
    case "doctor": {
      // src/doctor.js: no network call, no record changed, the wallet file read only for its two addresses, no key printed.
      const r = doctorReport();
      return out(doctorLines(r).map((l) => clean(l, 600)).join("\n"), r);
    }
  }
}
