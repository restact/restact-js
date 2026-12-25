// What a launcher gives the spawn (ADR 0024 sections 2 and 7): an argv prefix (empty, or a wrapper that runs the rest), and
// the Node and package paths the child runs from, as the child sees them. A preset launcher also carries what the host
// needs to read its start: under bubblewrap the status descriptor and the system layout the argv was built from, under
// the uid preset the id range and the argv that runs a command as one slot's uid. An operator's launcher carries its
// argv as the prefix, with {id} still in it, and the environment and end command it names.
import { lstatSync } from "node:fs";
import { bwrapArgv, INSIDE, STATUS_FD, type SystemLayout } from "../../process/bubblewrap.ts";
import {
  type CheckedProcessOptions,
  type OperatorLauncher,
  UID_MIN_PROCESSES,
} from "../../process/options.ts";
import {
  MAX_PROCESSES,
  SETPRIV,
  SETPRIV_BIN,
  type SetprivPath,
  slotArgv,
} from "../../process/uid.ts";
import type { HostFacts } from "./host.ts";
import { errnoOf } from "./readings.ts";

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export type Launcher = Readonly<{
  prefix: readonly string[];
  node: string;
  root: string;
  preset?: BubblewrapPreset | UidPreset | OperatorPreset;
  // Uid preset: whether the one lstat of the choice saw a link at /usr/bin/setpriv, or chose /bin/setpriv, which it does
  // not look at. The chain is then read even where the program itself is missing or cannot run.
  setprivMayBeLink?: boolean;
}>;

export type BubblewrapPreset = Readonly<{
  k: "bubblewrap";
  statusFd: typeof STATUS_FD;
  layout: SystemLayout;
}>;

export type OperatorPreset = Readonly<{
  k: "operator";
  end?: readonly string[];
  env: OperatorLauncher["env"];
}>;

// slots is the range's slot count (maxProcesses); the spare id, uidBase + slots, is the helper's alone.
export type UidPreset = Readonly<{
  k: "uid";
  range: Readonly<{ uidBase: number; slots: number }>;
  // Chosen once: the path that is checked, probed, and run for the helper and every slot.
  setpriv: SetprivPath;
  slotPrefix(uid: number): readonly string[];
}>;

export function launcherFor(
  o: CheckedProcessOptions,
  host: HostFacts,
  layout: SystemLayout,
  // The uid preset's slot count; the other presets do not read it.
  maxProcesses?: number,
  // The uid preset's choice of setpriv; a test seam, never an option.
  lstat: (path: string) => unknown = lstatSync,
): Launcher {
  switch (o.wrapper.k) {
    case "none":
      return Object.freeze({ __proto__: null, prefix: [], node: host.node, root: host.root });
    case "bubblewrap":
      // The layout the argv is built from is the one step 0 judges, so what is judged is what is bound.
      return Object.freeze({
        __proto__: null,
        prefix: bwrapArgv({ node: host.node, root: host.root, layout }),
        node: INSIDE.node,
        root: INSIDE.root,
        preset: Object.freeze({ __proto__: null, k: "bubblewrap", statusFd: STATUS_FD, layout }),
      });
    case "uid": {
      const range = Object.freeze({
        __proto__: null,
        uidBase: o.wrapper.uidBase,
        slots: slotCount(maxProcesses),
      });
      const { setpriv, mayBeLink } = chooseSetpriv(lstat);
      // A slot runs on the host's own Node and package: setpriv changes ids and nothing else.
      return Object.freeze({
        __proto__: null,
        prefix: [],
        node: host.node,
        root: host.root,
        setprivMayBeLink: mayBeLink,
        preset: Object.freeze({
          __proto__: null,
          k: "uid",
          range,
          setpriv,
          slotPrefix: (uid: number) => slotArgv(uid, setpriv),
        }),
      });
    }
    case "operator": {
      const { argv, end, env, node, root } = o.wrapper.launcher;
      return Object.freeze({
        __proto__: null,
        prefix: argv,
        node: node ?? host.node,
        root: root ?? host.root,
        preset: Object.freeze({
          __proto__: null,
          k: "operator",
          ...(end === undefined ? {} : { end }),
          env,
        }),
      });
    }
    default:
      throw new Error("restact: internal error: an unknown wrapper");
  }
}

// Only a path that does not exist moves the preset to /bin. Anything else at /usr/bin/setpriv is judged as before,
// so that spoiling it cannot pick another program. lstat, so a dangling link counts as present.
function chooseSetpriv(lstat: (path: string) => unknown): {
  setpriv: SetprivPath;
  mayBeLink: boolean;
} {
  try {
    const found = lstat(SETPRIV) as { mode: number };
    return { setpriv: SETPRIV, mayBeLink: (found.mode & S_IFMT) === S_IFLNK };
  } catch (e) {
    if (errnoOf(e) === "ENOENT") return { setpriv: SETPRIV_BIN, mayBeLink: true };
  }
  return { setpriv: SETPRIV, mayBeLink: false };
}

function slotCount(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < UID_MIN_PROCESSES || n > MAX_PROCESSES) {
    throw new TypeError(
      "restact: the uid preset needs maxProcesses, a whole number from " +
        String(UID_MIN_PROCESSES) +
        " to " +
        String(MAX_PROCESSES),
    );
  }
  return n;
}
