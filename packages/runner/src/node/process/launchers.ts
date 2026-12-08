// What a launcher gives the spawn (ADR 0024 sections 2 and 7): an argv prefix (empty, or a wrapper that runs the rest), and
// the Node and package paths the child runs from, as the child sees them. A preset launcher also carries what the host
// needs to read its start: the status descriptor and the system layout the argv was built from.
import { bwrapArgv, INSIDE, STATUS_FD, type SystemLayout } from "../../process/bubblewrap.ts";
import type { CheckedProcessOptions } from "../../process/options.ts";
import type { HostFacts } from "./host.ts";

export type Launcher = Readonly<{
  prefix: readonly string[];
  node: string;
  root: string;
  preset?: Readonly<{ k: "bubblewrap"; statusFd: typeof STATUS_FD; layout: SystemLayout }>;
}>;

export function launcherFor(
  o: CheckedProcessOptions,
  host: HostFacts,
  layout: SystemLayout,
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
      throw new Error("restact: the uid preset is not implemented yet (ADR 0024 slice 6c)");
    case "operator":
      throw new Error("restact: an operator's launcher is not implemented yet (ADR 0024 slice 6d)");
    default:
      throw new Error("restact: internal error: an unknown wrapper");
  }
}
