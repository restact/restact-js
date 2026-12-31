// The external front's refusal catalogue (ADR 0042 section 10) and the error that carries a refusal. A string that came
// from the server or from workerd is shown through printableAscii, then escapeAndCut, so it is quoted and cannot add a
// line that reads like Fix:, Opt-out: or Docs:. A number, a front-owned word and the front's own text are bare.
import { type CatalogueBlock, catalogueMessage } from "../catalogue.ts";
import { COST_BASE } from "../process/cost.ts";
import { shown } from "./shown.ts";

// A full URL: an installed package has no docs directory to open.
export const EXTERNAL_DOCS_PAGE =
  "https://github.com/restact/restact-js/blob/main/docs/external-executor.md";
const SUBJECT = "the external executor driver";

export const EXTERNAL_CODES = [
  "external-unreachable",
  "external-upgrade",
  "external-hello",
  "external-wire",
  "external-pin",
  "external-loopback",
  "external-uncontained",
  "external-global-scope",
] as const;
export type ExternalCode = (typeof EXTERNAL_CODES)[number];
export type ExternalRefusal = {
  code: ExternalCode;
  values: Readonly<Record<string, string | number | boolean>>;
  raw?: string;
};

type Values = ExternalRefusal["values"];
type Entry = {
  cause: (v: Values) => string;
  fix: (v: Values) => string;
  optOut: CatalogueBlock["optOut"];
};

// A value a text reads. A missing key, or one that is not a string, number or boolean, throws: a text never says
// "unknown", and an object's toString never runs here.
function scalar(v: Values, key: string): string | number | boolean {
  const x = Object.hasOwn(v, key) ? v[key] : undefined;
  if (typeof x !== "string" && typeof x !== "number" && typeof x !== "boolean") {
    throw new TypeError("restact: the refusal has no usable value " + JSON.stringify(key));
  }
  return x;
}
// A string the server or workerd sent: printable ASCII, quoted, cut.
const quoted = (v: Values, key: string): string => shown(String(scalar(v, key)));
// A server string in a place that is not quoted: the same escaping without the quote marks.
const inline = (s: string): string => shown(s).slice(1, -1);
// A number, or a word the front owns.
const bare = (v: Values, key: string): string => String(scalar(v, key));
// A value the server sent where the text reads it as a word, such as a preset name.
const word = (v: Values, key: string): string => inline(bare(v, key));

const HELLO_REFUSED = "the server refused: ";
// A hello reason is one of the front's own phrases, except the server's refusal reason, which is quoted.
function helloWhy(v: Values): string {
  const why = bare(v, "why");
  return why.startsWith(HELLO_REFUSED)
    ? HELLO_REFUSED + shown(why.slice(HELLO_REFUSED.length))
    : inline(why);
}

function upgradeDetail(status: number, v: Values): string {
  if (status === 404) return "; it answers HTTP but is not an executor server";
  if (status === 503) return "; the executor server is at its maxConnections";
  if (status >= 300 && status <= 399) return "; the redirect was not followed";
  if (status === 101) {
    // A 101 is only refused for what it lacks or names; the carrier reports which in the "why" value when it has one.
    return Object.hasOwn(v, "why") && v.why === "extension"
      ? " naming an extension or a subprotocol"
      : " without a webSocket";
  }
  return "";
}

// The front's own recomputed digest is a build fault of the front, so it has its own text, not the server's.
export const OWN_DIGEST = "this front's own integrityDigest, recomputed at construction";
const isOwnDigest = (v: Values): boolean => bare(v, "field") === OWN_DIGEST;

const ENTRIES: Record<ExternalCode, Entry> = {
  "external-unreachable": {
    cause: (v) =>
      "the executor server did not answer the upgrade at " +
      bare(v, "where") +
      " (" +
      (Object.hasOwn(v, "message") && v.message !== undefined ? quoted(v, "message") + "; " : "") +
      (Object.hasOwn(v, "reference") && v.reference !== undefined
        ? "reference " + quoted(v, "reference")
        : "no reference") +
      "). workerd does not tell these apart: no server at the path; a socketPath that differs from the config's unix: address; the front's user outside the socket directory's group, a missing setgid bit, or a default ACL on the directory; a stale socket with nothing listening. workerd's log line whose wdErrId equals the reference names the OS error",
    fix: () =>
      "start the executor server, then check that its socketPath equals the config's unix: address and that workerd's user is in the socket directory's group",
    optOut: "none",
  },
  "external-upgrade": {
    cause: (v) => {
      // A failure with no HTTP status (a non-object answer) names none.
      if (!Object.hasOwn(v, "status"))
        return bare(v, "where") + " answered the upgrade with no HTTP status";
      const status = Number(scalar(v, "status"));
      return (
        bare(v, "where") +
        " answered the upgrade with status " +
        String(status) +
        upgradeDetail(status, v)
      );
    },
    fix: (v) =>
      Object.hasOwn(v, "status") && Number(scalar(v, "status")) === 503
        ? "retry once the server's calls drain, or raise its maxConnections"
        : "point the binding at the executor server's socket",
    optOut: "none",
  },
  "external-hello": {
    cause: (v) =>
      "the executor server's first frame was not a valid hello within 5 s (" + helloWhy(v) + ")",
    fix: () =>
      "start the executor server and this front from one @restact/runner version; if they match, report it",
    optOut: "none",
  },
  "external-wire": {
    cause: (v) =>
      "the executor server speaks wire " +
      word(v, "serverWire") +
      (Object.hasOwn(v, "serverVersion") && v.serverVersion !== undefined
        ? " at @restact/runner " + quoted(v, "serverVersion")
        : "") +
      "; this front speaks wire 1 at " +
      bare(v, "frontVersion"),
    fix: () =>
      "build the Worker bundle and start the server from one @restact/runner version, then restart both",
    optOut: "none",
  },
  "external-pin": {
    cause: (v) =>
      isOwnDigest(v)
        ? OWN_DIGEST +
          ", differs from the one its build wrote, so this front's runner files changed after the build"
        : "the executor server's " +
          bare(v, "field") +
          " differs from this front's, so the two run different runner bytes",
    fix: (v) =>
      isOwnDigest(v)
        ? "Rebuild the front from one restact-js release and deploy it again"
        : "build the Worker bundle and start the server from one @restact/runner install, then restart both",
    optOut: "none",
  },
  "external-loopback": {
    cause: () =>
      "the executor server listens on loopback, where any local user can submit jobs or stand in for the server",
    fix: () =>
      "bind the front to the server over a Unix socket (" +
      EXTERNAL_DOCS_PAGE +
      "#wrangler-dev covers wrangler dev)",
    optOut: {
      option: "trustedLocalUsers: true on both halves, development only",
      cost: "any local user can submit jobs or stand in for the server",
    },
  },
  "external-uncontained": {
    cause: (v) =>
      "the executor server reports uncontained: true (preset " +
      word(v, "preset") +
      ", reach " +
      word(v, "reach") +
      ")",
    fix: () =>
      "start the executor server without uncontained: true, under a preset (bubblewrap or uid) or under a launcher of your own that passes the reach test",
    optOut: {
      option: "uncontained: true on the front",
      cost:
        COST_BASE +
        " An escape that owns the server reaches every open call's imports, inputs and answers.",
    },
  },
  "external-global-scope": {
    cause: (v) =>
      "the driver was built outside a request, and workerd refuses I/O at global scope (" +
      quoted(v, "message") +
      ")",
    fix: () =>
      "build the driver inside a handler: use createExternalHandler, or call createExternalDriver from fetch",
    optOut: "none",
  },
};

// A code outside the catalogue (an inherited name included) is refused before any text is built.
function entryOf(code: unknown): Entry {
  if (typeof code !== "string" || !Object.hasOwn(ENTRIES, code)) {
    throw new TypeError("restact: not a refusal code");
  }
  return ENTRIES[code as ExternalCode];
}

function blockOf(r: ExternalRefusal): CatalogueBlock {
  const e = entryOf(r.code);
  if (typeof r.values !== "object" || r.values === null) {
    throw new TypeError("restact: a refusal needs its values object");
  }
  return {
    code: r.code,
    cause: e.cause(r.values),
    fix: e.fix(r.values),
    optOut: e.optOut,
    ...(r.raw === undefined ? {} : { raw: r.raw }),
  };
}

export function externalRefusalText(r: ExternalRefusal): string {
  return catalogueMessage(SUBJECT, [blockOf(r)], EXTERNAL_DOCS_PAGE);
}

export class ExternalExecutorRefusedError extends Error {
  readonly code: ExternalCode;
  readonly refusal: ExternalRefusal;
  constructor(refusal: ExternalRefusal, message: string) {
    super(message);
    this.name = "ExternalExecutorRefusedError";
    this.code = refusal.code;
    this.refusal = refusal;
  }
}

// The error holds its own frozen copy, so a later write to the caller's values cannot change what it reports.
export function refuseExternal(r: ExternalRefusal): ExternalExecutorRefusedError {
  const copy: ExternalRefusal = Object.freeze({
    ...r,
    values: Object.freeze({ ...r.values }),
  });
  const message = externalRefusalText(copy);
  return new ExternalExecutorRefusedError(copy, message);
}
