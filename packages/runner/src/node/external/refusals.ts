// The executor server's refusal catalogue (ADR 0042 section 10). A value is printed escaped on one line, not quoted:
// the operator's own paths and numbers, and the few strings a filesystem or a package.json supplied, can never add a
// line that reads like Fix:, Opt-out: or Docs:.
import { type CatalogueBlock, catalogueMessage } from "../../catalogue.ts";
import { EXTERNAL_DOCS_PAGE } from "../../external/refusals.ts";
import { escapeAndCut } from "../../stubs.ts";

const SUBJECT = "the executor server";

export const SERVER_CODES = [
  "gen-hash",
  "server-uid",
  "socket-dir",
  "socket-ancestor",
  "socket-path",
  "socket-in-use",
  "socket-group",
  "socket-in-sandbox",
  "ws-missing",
  "ws-version",
  "open-files",
] as const;
export type ServerCode = (typeof SERVER_CODES)[number];
export type ServerRefusal = {
  code: ServerCode;
  values: Readonly<Record<string, string | number>>;
  raw?: string;
};

type Values = ServerRefusal["values"];
type Entry = { cause: (v: Values) => string; fix: string };

// A missing or non-scalar value throws: a text never says "unknown".
function val(v: Values, key: string): string {
  const x = Object.hasOwn(v, key) ? v[key] : undefined;
  if (typeof x !== "string" && typeof x !== "number") {
    throw new TypeError("restact: the refusal has no usable value " + JSON.stringify(key));
  }
  return escapeAndCut(String(x)).line.slice(1, -1);
}

const WS_FIX = "install it beside @restact/runner: pnpm add ws@^8.23.4 (npm install ws@^8.23.4)";

const ENTRIES: Record<ServerCode, Entry> = {
  "gen-hash": {
    cause: (v) =>
      "gen/integrity.js records integrityDigest " +
      val(v, "recorded") +
      ", but its exports hash to " +
      val(v, "computed") +
      ", so the generated files changed after the generator wrote them",
    fix: "reinstall @restact/runner, or in a checkout run node scripts/ensure-gen.ts",
  },
  "server-uid": {
    cause: () => "the executor server runs as uid 0 and its pool does not use the uid preset",
    fix: "run it as a user of its own: User= in the systemd unit, or the container's user; only the uid preset has a use for root",
  },
  "socket-dir": {
    cause: (v) => "the socket's directory " + val(v, "dir") + " " + val(v, "why"),
    fix: "make the directory owned by the server's user, group workerd's user's group, mode 2750, as the tmpfiles.d line d /run/restact 2750 restact-executor restact-front - does",
  },
  "socket-ancestor": {
    cause: (v) => val(v, "path") + ", on the way to the socket, " + val(v, "why"),
    fix: "put the socket under $XDG_RUNTIME_DIR for one-user development, or in a tmpfiles.d directory under /run for production",
  },
  "socket-path": {
    cause: (v) =>
      Object.hasOwn(v, "owner")
        ? val(v, "path") +
          " is a socket owned by uid " +
          val(v, "owner") +
          ", not the server's uid " +
          val(v, "uid") +
          "; it was neither connected to nor removed"
        : val(v, "path") + " is a " + val(v, "kind") + ", not a socket; it was not removed",
    fix: "remove it, or choose another socketPath",
  },
  "socket-in-use": {
    cause: (v) =>
      Object.hasOwn(v, "what")
        ? "after listen, " +
          val(v, "path") +
          " is not this server's socket of mode 0660 (" +
          val(v, "what") +
          ")"
        : "a server answers at " + val(v, "path"),
    fix: "stop the other executor server, or give this one another socketPath",
  },
  "socket-group": {
    cause: (v) =>
      "the socket's group " + val(v, "gid") + " is not its directory's group " + val(v, "dirGid"),
    fix: "set the directory's setgid bit, as mode 2750 does",
  },
  "socket-in-sandbox": {
    cause: (v) =>
      Object.hasOwn(v, "errno")
        ? val(v, "source") +
          ", which the bubblewrap preset binds into every child, cannot be resolved (" +
          val(v, "errno") +
          "), so the socket's directory " +
          val(v, "dir") +
          " cannot be compared with it"
        : "the socket's directory " +
          val(v, "dir") +
          " lies in " +
          val(v, "source") +
          ", which the bubblewrap preset binds into every child, and a child can connect to a socket through a read-only bind",
    fix: "put the socket in a directory of its own outside the package and /usr: a tmpfiles.d directory under /run for production, or one under $XDG_RUNTIME_DIR for one-user development",
  },
  "ws-missing": {
    cause: (v) => "the ws package cannot be imported from " + val(v, "base"),
    fix: WS_FIX,
  },
  "ws-version": {
    cause: (v) => "ws " + val(v, "found") + " is outside ^8.23.4; 8.23.4 fixes GHSA-25qv-j4h4-x525",
    fix: WS_FIX,
  },
  "open-files": {
    cause: (v) =>
      Object.hasOwn(v, "why")
        ? "the soft open-file limit could not be read from /proc/self/limits"
        : "the soft open-file limit is " +
          val(v, "soft") +
          ", below the " +
          val(v, "need") +
          " this server needs: " +
          val(v, "acceptCap") +
          " for connections, " +
          val(v, "children") +
          " for the pool's children and " +
          val(v, "own") +
          " of its own",
    fix: "raise the open-file limit (LimitNOFILE= in the systemd unit, ulimit -n in a shell), or lower maxConnections or the pool's maxProcesses",
  },
};

// A code outside the catalogue (an inherited name included) is refused before any text is built.
function blockOf(r: ServerRefusal): CatalogueBlock {
  if (typeof r.code !== "string" || !Object.hasOwn(ENTRIES, r.code)) {
    throw new TypeError("restact: not a refusal code");
  }
  const e = ENTRIES[r.code];
  return {
    code: r.code,
    cause: e.cause(r.values),
    fix: e.fix,
    optOut: "none",
    ...(r.raw === undefined ? {} : { raw: r.raw }),
  };
}

export function serverRefusalText(r: ServerRefusal): string {
  return catalogueMessage(SUBJECT, [blockOf(r)], EXTERNAL_DOCS_PAGE);
}

export class ExecutorServerRefusedError extends Error {
  readonly code: ServerCode;
  readonly refusals: readonly ServerRefusal[];
  constructor(refusals: readonly ServerRefusal[], message: string) {
    super(message);
    this.name = "ExecutorServerRefusedError";
    this.code = (refusals[0] as ServerRefusal).code;
    this.refusals = refusals;
  }
}

export function refuseServer(rs: readonly ServerRefusal[]): ExecutorServerRefusedError {
  const blocks = rs.map((r) => ({ r, b: blockOf(r) }));
  const rank = (c: ServerCode): number => SERVER_CODES.indexOf(c);
  const sorted = blocks.sort((a, b) => rank(a.r.code) - rank(b.r.code));
  const message = catalogueMessage(
    SUBJECT,
    sorted.map((x) => x.b),
    EXTERNAL_DOCS_PAGE,
  );
  return new ExecutorServerRefusedError(Object.freeze(sorted.map((x) => x.r)), message);
}
