// The external front's options (ADR 0042 section 10). Read as process/options.ts reads them: own data properties only,
// each once, so a getter, a prototype or a Proxy trap cannot change an answer between the check and the use.
import type { ExecutorEvent } from "../events.ts";
import { checkTenantKey } from "../workerd/slots.ts";
import { bindingUpgrade, type Upgrade, type UpgradeInit, urlUpgrade } from "./carrier.ts";

export type ExternalDriverOptions = {
  binding?: { fetch: (url: string, init: UpgradeInit) => unknown };
  url?: string;
  trustedLocalUsers?: boolean;
  uncontained?: boolean;
  tenantKey: string | Uint8Array;
  /** The request-aware waitUntil export from cloudflare:workers. */
  waitUntil: (build: Promise<unknown>) => void;
  onEvent?: (e: ExecutorEvent) => unknown;
};

export type CheckedExternalOptions = Readonly<{
  open: Upgrade;
  form: "binding" | "url";
  where: string;
  trustedLocalUsers: boolean;
  uncontained: boolean;
  tenantKey: Uint8Array<ArrayBuffer>;
  waitUntil: ExternalDriverOptions["waitUntil"];
  // Always set, so an absent one is never read from Object.prototype.
  onEvent: ((e: ExecutorEvent) => unknown) | undefined;
}>;

// Only the two loopback literals: a name could resolve elsewhere, and a path or user info is never needed.
const URL_RULE = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/;
const URL_SHAPE =
  "must be http://127.0.0.1:<port> or http://[::1]:<port>, port 1 to 65535, with no path, query, fragment or user info";

type Problem = { option: string; message: string };

const ABSENT = Symbol("absent");
const TENANT_REQUIRED =
  "required. It is a secret of at least 32 bytes, a string or Uint8Array, that keys the tenant name the executor server sees. Make one from 32 random bytes (openssl rand -hex 32), pass it to the Worker as a secret binding, and give every front that reaches one executor server the same key";
const POOL_SIDE =
  "belongs in the executor server's pool options; this front takes it from the server's hello";
const DYNAMIC_SIDE = "belongs to the Dynamic Workers driver, createWorkerdDriver";
const REFUSED: readonly (readonly [string, string])[] = [
  ["maxTicks", POOL_SIDE],
  ["wasmMaxMemoryBytes", POOL_SIDE],
  ["externallyContained", "has no meaning here: containment is proven at the executor server"],
  ["budget", DYNAMIC_SIDE],
  ["slots", DYNAMIC_SIDE],
];

const ORDER = [
  "binding",
  "url",
  "trustedLocalUsers",
  "uncontained",
  "tenantKey",
  "waitUntil",
  "onEvent",
  ...REFUSED.map(([n]) => n),
];

const isBinding = (v: unknown): v is NonNullable<ExternalDriverOptions["binding"]> => {
  try {
    return (
      typeof v === "object" && v !== null && typeof (v as { fetch?: unknown }).fetch === "function"
    );
  } catch {
    // A binding whose fetch getter throws is not a service binding.
    return false;
  }
};

export function checkExternalOptions(o: unknown): CheckedExternalOptions {
  const problems: Problem[] = [];
  const bad = (option: string, message: string): void => {
    problems.push({ option, message });
  };
  if (typeof o !== "object" || o === null) {
    throw new TypeError(
      "restact: invalid external executor options: the options must be an object.",
    );
  }
  const read = (key: string): unknown => {
    try {
      if (!Object.hasOwn(o, key)) return ABSENT;
      const v = (o as Record<string, unknown>)[key];
      return v === undefined ? ABSENT : v;
    } catch {
      bad(key, "reading it threw");
      return ABSENT;
    }
  };
  const flag = (key: string): boolean => {
    const v = read(key);
    if (v === ABSENT) return false;
    if (typeof v !== "boolean") {
      bad(key, "must be a boolean");
      return false;
    }
    return v;
  };

  const binding = read("binding");
  const url = read("url");
  let open: Upgrade | undefined;
  let form: "binding" | "url" = "binding";
  let where = "the binding";
  if ((binding === ABSENT) === (url === ABSENT)) {
    // Both or neither: the form is ambiguous, so the binding's own shape is not judged.
    if (!problems.some((p) => p.option === "binding")) {
      bad("binding", "set exactly one of binding and url");
    }
  } else if (binding !== ABSENT) {
    if (isBinding(binding)) open = bindingUpgrade(binding);
    else bad("binding", "must be a service binding: an object whose fetch is a function");
  }
  const trustedLocalUsers = flag("trustedLocalUsers");
  if (url !== ABSENT) {
    const m = typeof url === "string" ? URL_RULE.exec(url) : null;
    if (typeof url !== "string" || m === null || Number(m[2]) > 65_535) bad("url", URL_SHAPE);
    else if (!trustedLocalUsers) {
      bad("url", "needs trustedLocalUsers: true; the URL form is for development only");
    } else if (binding === ABSENT) {
      open = urlUpgrade(url, globalThis.fetch);
      form = "url";
      where = "the URL " + url;
    }
  }
  const uncontained = flag("uncontained");

  let tenantKey: Uint8Array<ArrayBuffer> | undefined;
  const key = read("tenantKey");
  if (key === ABSENT) {
    if (!problems.some((p) => p.option === "tenantKey")) bad("tenantKey", TENANT_REQUIRED);
  } else {
    try {
      tenantKey = checkTenantKey(key, "createExternalDriver");
    } catch (e) {
      bad("tenantKey", e instanceof Error ? e.message : "is not usable");
    }
  }

  const waitUntil = read("waitUntil");
  if (typeof waitUntil !== "function" && !problems.some((p) => p.option === "waitUntil"))
    bad("waitUntil", "pass the waitUntil function from cloudflare:workers");

  let onEvent: ((e: ExecutorEvent) => unknown) | undefined;
  const ev = read("onEvent");
  if (ev !== ABSENT) {
    if (typeof ev === "function") onEvent = ev as (e: ExecutorEvent) => unknown;
    else bad("onEvent", "must be a function");
  }

  for (const [name, message] of REFUSED) if (read(name) !== ABSENT) bad(name, message);

  // A getter that threw is noted when read, so the list is put back in the fixed order here.
  const rank = (p: Problem): number => {
    const i = ORDER.indexOf(p.option);
    return i < 0 ? ORDER.length : i;
  };
  problems.sort((a, b) => rank(a) - rank(b));

  if (problems.length > 0 || open === undefined || tenantKey === undefined) {
    throw new TypeError(
      "restact: invalid external executor options: " +
        problems.map((p) => p.option + ": " + p.message).join("; ") +
        ".",
    );
  }
  return Object.freeze({
    open,
    form,
    where,
    trustedLocalUsers,
    uncontained,
    tenantKey,
    waitUntil: waitUntil as ExternalDriverOptions["waitUntil"],
    onEvent,
  });
}
