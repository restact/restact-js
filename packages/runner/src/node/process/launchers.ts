// What a launcher gives the spawn (ADR 0024 sections 2 and 7): an argv prefix (empty, or a wrapper that runs the rest), and
// the Node and package paths the child runs from, as the child sees them. A preset launcher also carries what the host
// needs to read its start: under bubblewrap the status descriptor and the system layout the argv was built from, under
// the uid preset the id range and the argv that runs a command as one slot's uid.
import { bwrapArgv, INSIDE, STATUS_FD, type SystemLayout } from "../../process/bubblewrap.ts";
import type { CheckedProcessOptions } from "../../process/options.ts";
import { MAX_RANGE_SLOTS, slotArgv } from "../../process/uid.ts";
import type { HostFacts } from "./host.ts";

export type Launcher = Readonly<{
  prefix: readonly string[];
  node: string;
  root: string;
  preset?: BubblewrapPreset | UidPreset;
}>;

export type BubblewrapPreset = Readonly<{
  k: "bubblewrap";
  statusFd: typeof STATUS_FD;
  layout: SystemLayout;
}>;

// slots is the range's slot count (maxProcesses); the spare id, uidBase + slots, is the helper's alone.
export type UidPreset = Readonly<{
  k: "uid";
  range: Readonly<{ uidBase: number; slots: number }>;
  slotPrefix(uid: number): readonly string[];
}>;

export function launcherFor(
  o: CheckedProcessOptions,
  host: HostFacts,
  layout: SystemLayout,
  // The uid preset's slot count; the other presets do not read it.
  maxProcesses?: number,
): Launcher {
  switch (o.wrapper.k) {
    case "none":
      return Object.freeze({ prefix: [], node: host.node, root: host.root });
    case "bubblewrap":
      // The layout the argv is built from is the one step 0 judges, so what is judged is what is bound.
      return Object.freeze({
        prefix: bwrapArgv({ node: host.node, root: host.root, layout }),
        node: INSIDE.node,
        root: INSIDE.root,
        preset: Object.freeze({ k: "bubblewrap", statusFd: STATUS_FD, layout }),
      });
    case "uid":
      // A slot runs on the host's own Node and package: setpriv changes ids and nothing else.
      return Object.freeze({
        prefix: [],
        node: host.node,
        root: host.root,
        preset: Object.freeze({
          k: "uid",
          range: Object.freeze({ uidBase: o.wrapper.uidBase, slots: slotCount(maxProcesses) }),
          slotPrefix: slotArgv,
        }),
      });
    case "operator":
      throw new Error("restact: an operator's launcher is not implemented yet (ADR 0024 slice 6d)");
    default:
      throw new Error("restact: internal error: an unknown wrapper");
  }
}

function slotCount(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_RANGE_SLOTS) {
    throw new TypeError(
      "restact: the uid preset needs maxProcesses, a whole number from 1 to " +
        String(MAX_RANGE_SLOTS),
    );
  }
  return n;
}
