// The offer a seller answers an unpaid request with: x402 version 2, scheme "exact", the chain's USDC. The field names are those of
// the x402 specification (docs/sell.md lists the pages read), in the shape the kit's own buyer reads (src/x402.js).

import { isAddress as isSolanaAddress } from "@solana/kit";
import { isAddress } from "viem";
import { stableUnits } from "../amount.js";
import { chainsWith, getChain, isEvm, labelOf, orList } from "../chains.js";
import { UsageError } from "../errors.js";
import { activeSealedWallet as sealedWallet } from "../wallet-choice.js"; // the chosen wallet's address is the default payee

export const SELL_CHAINS = Object.freeze(chainsWith("x402"));
/** How long a buyer's authorization is asked to live. The kit's own buyer signs none longer than 300 s. */
export const MAX_TIMEOUT_S = 120;
/** The EIP-712 domain version of USDC on the EVM chains above (its name is the chain table's token name). */
const USDC_DOMAIN_VERSION = "2";

export function sellChain(chain) {
  if (!SELL_CHAINS.includes(chain)) throw new UsageError(`--chain is ${orList(SELL_CHAINS)}: the chains this kit sells over x402 on`);
  return chain;
}

/** `--price` as USDC base units. Read as text, never through a float. */
export function priceUnits(price) {
  if (typeof price !== "string" || !/^\d{1,9}(\.\d{1,6})?$/.test(price)) throw new UsageError("--price is a number of US dollars with at most 6 decimals, like 0.01");
  try {
    return stableUnits(price);
  } catch {
    throw new UsageError("--price must be more than 0");
  }
}

export function checkPayTo(chain, address) {
  const good = isEvm(chain) ? isAddress(String(address)) : isSolanaAddress(String(address));
  if (!good) throw new UsageError(`--to is not a valid ${labelOf(chain)} address. A mixed-case EVM address must have a correct checksum`);
  return String(address);
}

/**
 * Where the money goes: `--to`, else this agent's own address, read from the folder's seal (integrity.json holds the two addresses).
 * The wallet file, which holds the private keys, is never opened here: receiving signs nothing.
 */
export function payToFor(chain, given) {
  if (given !== undefined) return checkPayTo(chain, given);
  const wallet = sealedWallet();
  const own = wallet && (isEvm(chain) ? wallet.evm : wallet.solana);
  if (!own) throw new UsageError("there is no wallet in this folder to be paid to. Give the address with --to, or create the wallet with `sato-agent init`");
  return checkPayTo(chain, own);
}

/** One `accepts` entry. `feePayer` (Solana only) comes from the facilitator's GET /supported: it pays the transaction's fee. */
export function requirementsFor({ chain, units, payTo, feePayer }) {
  const c = getChain(chain);
  const usdc = c.stables.USDC;
  const extra = isEvm(chain) ? { name: usdc.name, version: USDC_DOMAIN_VERSION } : { feePayer };
  if (!isEvm(chain) && !feePayer) throw new Error("a Solana offer needs the facilitator's fee payer");
  return { scheme: "exact", network: c.x402.caip2, amount: units.toString(), asset: usdc.address ?? usdc.mint, payTo, maxTimeoutSeconds: MAX_TIMEOUT_S, extra };
}

const SCHEMA_DRAFT = "https://json-schema.org/draft/2020-12/schema";

/** The Bazaar discovery extension (specs/extensions/bazaar.md): how to call the resource, and a schema that the call matches. */
export function bazaarExtension({ method, outputType }) {
  const takesBody = method === "POST";
  const input = takesBody ? { type: "http", method, bodyType: "text", body: "" } : { type: "http", method };
  const properties = { type: { type: "string", const: "http" }, method: { type: "string", enum: takesBody ? ["POST", "PUT", "PATCH"] : ["GET", "HEAD", "DELETE"] } };
  if (takesBody) Object.assign(properties, { bodyType: { type: "string", enum: ["json", "form-data", "text"] }, body: { type: "string" } });
  return {
    info: { input, output: { type: outputType } },
    schema: {
      $schema: SCHEMA_DRAFT,
      type: "object",
      properties: {
        input: { type: "object", properties, required: takesBody ? ["type", "method", "bodyType", "body"] : ["type", "method"], additionalProperties: false },
        output: { type: "object", properties: { type: { type: "string" } }, required: ["type"] },
      },
      required: ["input"],
    },
  };
}

/** `--name`: the spec's serviceName, printable ASCII of at most 32 characters. */
export function checkName(name) {
  if (name !== undefined && !/^[\x20-\x7e]{1,32}$/.test(name)) throw new UsageError("--name is at most 32 printable ASCII characters");
  return name;
}

export function checkDescription(text) {
  if (text !== undefined && (!text.trim() || text.length > 500 || /[\u0000-\u001f\u007f]/.test(text))) throw new UsageError("--description is one line of at most 500 characters");
  return text;
}

/** The whole PaymentRequired object. `discover` ({ method, outputType }) adds the discovery metadata; without it there is none. */
export function paymentRequired({ requirements, url, name, description, mimeType, discover = null, error = "PAYMENT-SIGNATURE header is required" }) {
  const resource = { url, ...(description ? { description } : {}), ...(mimeType ? { mimeType } : {}), ...(name ? { serviceName: name } : {}) };
  return { x402Version: 2, error, resource, accepts: [requirements], ...(discover ? { extensions: { bazaar: bazaarExtension(discover) } } : {}) };
}

export const encodeHeader = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
