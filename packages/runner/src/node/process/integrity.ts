// The Node child's digest check. It hashes the same text as integrityDigestOf with synchronous node:crypto:
// crypto.subtle.digest starts libuv's thread pool, and under the uid preset RLIMIT_NPROC counts threads.
import { createHash } from "node:crypto";
import { integrityText } from "../../workerd/digest.ts";

export const integrityDigestSync = (ns: Readonly<Record<string, unknown>>): string =>
  createHash("sha256").update(integrityText(ns)).digest("hex");
