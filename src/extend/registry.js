// The extensions the owner added: one small file in the kit's folder, `extensions.json` (0600). It holds what the owner approved (the
// program, its arguments and the digests of its files, or the address of a server; the names of the environment variables it gets), the
// digest of every tool the server listed and the tools selected. It holds no value of any variable. It is covered by the kit's seal
// (src/integrity.js): a file the kit did not write is not used, and nothing on it is started. The seal holds no secret, so a program
// running as the same user that rewrites both is not caught.

import { randomUUID } from "node:crypto";
import { DamagedFile, Refused, UsageError } from "../errors.js";
import { parsePrivate, paths, withLock, writePrivate } from "../store.js";

export const registryFile = () => paths.extensions();

/** An extension's id: no "_", so that `ext_<id>_<tool>` reads one way only. */
export const ID = /^[a-z][a-z0-9-]{0,23}$/;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const integrity = () => import("../integrity.js");

export function checkId(id) {
  if (typeof id !== "string" || !ID.test(id)) throw new UsageError("an extension's name is 1 to 24 characters: lower-case letters, digits and \"-\", starting with a letter.");
  return id;
}

export async function readAll() {
  const { extensionsFile } = await integrity();
  const { text, problem } = extensionsFile();
  if (problem) throw new Refused([problem]);
  if (text === null) return {};
  const data = parsePrivate(text, registryFile());
  if (!isObject(data) || !isObject(data.extensions)) throw new DamagedFile(registryFile(), `${registryFile()} is not written as this kit writes it, so no extension is used. Tell the owner.`);
  return data.extensions;
}

/** The record for `id`, or a usage error that says how to see what is there. */
export async function get(id) {
  checkId(id);
  const all = await readAll();
  if (!Object.hasOwn(all, id)) throw new UsageError(`there is no extension called ${id}. \`sato-agent ext list\` shows the ones added here.`);
  return all[id];
}

const row = (id, status, extra = {}) => ({ id: randomUUID(), ts: new Date().toISOString(), kind: "extension", status, ext: id, ...extra });

/** Change the registry under its lock. `fn(all)` edits in place; `status` is what the ledger records. With none left, the file is removed. */
export function change(id, status, fn) {
  return withLock(
    async () => {
      const all = await readAll();
      const out = fn(all);
      const { commitExtensions } = await integrity();
      commitExtensions(Object.keys(all).length ? JSON.stringify({ extensions: all }, null, 2) + "\n" : null, row(id, status));
      return out;
    },
    { name: "extensions" },
  );
}

/**
 * A list the seal does not vouch for is set aside and every extension is removed with it. Returns null when the list is as the kit
 * wrote it, else `{ kept }`: where the copy is, or null when there was no file.
 */
export function setAside(id) {
  return withLock(
    async () => {
      const { commitExtensions, extensionsFile } = await integrity();
      const { text, problem } = extensionsFile();
      if (!problem) return null;
      const kept = text === null ? null : `${registryFile()}.tampered-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      if (kept) writePrivate(kept, text);
      commitExtensions(null, row(id, "set_aside"));
      return { kept };
    },
    { name: "extensions" },
  );
}
