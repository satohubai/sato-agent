// The exchange API key, from the environment only:
//   SATO_AGENT_CB_KEY_NAME + SATO_AGENT_CB_PRIVATE_KEY   the key's name and its EC private key in PEM form
//   SATO_AGENT_CB_KEY_FILE                               the path of the JSON file Coinbase gives ({"name", "privateKey"})
// Neither value is ever printed, logged, stored or returned, and no error here quotes anything that was read.

import { createPrivateKey } from "node:crypto";
import fs from "node:fs";
import { PlainError } from "../errors.js";

export const ENV = Object.freeze({ name: "SATO_AGENT_CB_KEY_NAME", key: "SATO_AGENT_CB_PRIVATE_KEY", file: "SATO_AGENT_CB_KEY_FILE", portfolio: "SATO_AGENT_CB_PORTFOLIO" });

/** A key name as Coinbase writes it, or a key id. Anything with another shape is not put into a request. */
const KEY_NAME = /^[A-Za-z0-9/_.-]{8,200}$/;

function fromFile(path) {
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    // The reader's own message can quote the file: it is dropped.
  }
  if (!doc || typeof doc !== "object") throw new PlainError(`The file named by ${ENV.file} could not be read as JSON. Nothing was sent.`);
  return { name: doc.name ?? doc.id, pem: doc.privateKey };
}

/** True when the environment names a key at all (it may still turn out to be unusable). */
export const configured = (env = process.env) => Boolean(env[ENV.file] || env[ENV.name] || env[ENV.key]);

/** { keyName, privateKey } for signing requests. Throws PlainError, which names the variable and never its value. */
export function credentials(env = process.env) {
  if (!configured(env)) throw new PlainError(`No exchange key is configured. The owner sets ${ENV.name} and ${ENV.key}, or ${ENV.file}, in the environment (never on a command line).`);
  const direct = Boolean(env[ENV.name] || env[ENV.key]);
  if (direct && env[ENV.file]) throw new PlainError(`Both ${ENV.file} and ${ENV.name}/${ENV.key} are set. Set one of the two ways.`);
  const { name, pem } = direct ? { name: env[ENV.name], pem: env[ENV.key] } : fromFile(env[ENV.file]);
  if (typeof name !== "string" || !KEY_NAME.test(name)) throw new PlainError(`The exchange key name is missing or is not in the shape Coinbase writes it (${direct ? ENV.name : "\"name\" in the key file"}).`);
  let privateKey = null;
  try {
    // A PEM kept on one line has its line breaks written as \n.
    privateKey = createPrivateKey(String(pem).replaceAll("\\n", "\n"));
  } catch {
    // no detail: it can describe the key
  }
  if (privateKey?.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new PlainError("The exchange private key is not an ECDSA P-256 key in PEM form. Create the Coinbase API key with the ECDSA signature algorithm (Ed25519 keys are not supported here).");
  }
  return { keyName: name, privateKey };
}
