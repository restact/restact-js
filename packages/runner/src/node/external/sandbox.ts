// What the bubblewrap preset binds into a child, against the executor server's socket directory (ADR 0042 X5). A
// read-only bind hides nothing from connect, so a socket directory under a bind source is in every child's reach.
import { realpathSync } from "node:fs";
import { bindSources, bwrapArgv } from "../../process/bubblewrap.ts";
import { readSystemLayout } from "../process/bubblewrap.ts";
import { hostPaths } from "../process/host.ts";
import type { ServerRefusal } from "./refusals.ts";

export type SandboxSource =
  | Readonly<{ path: string; real: string }>
  | Readonly<{ path: string; errno: string }>;

// Exported for its tests.
export function resolveSource(path: string): SandboxSource {
  try {
    return { path, real: realpathSync(path) };
  } catch (e) {
    return { path, errno: (e as NodeJS.ErrnoException).code ?? "unknown" };
  }
}

export function readSandboxSources(
  platform: NodeJS.Platform = process.platform,
): readonly SandboxSource[] {
  if (platform !== "linux") return [];
  const { node, root } = hostPaths();
  const argv = bwrapArgv({ node, root, layout: readSystemLayout() });
  // The root by name as well: the rule holds if the preset ever binds the package in parts.
  return [...new Set([root, ...bindSources(argv)])].map((p) => resolveSource(p));
}

// By whole components: /usr/libexec is not below /usr/lib.
const holds = (source: string, dir: string): boolean =>
  dir === source || dir.startsWith(source.endsWith("/") ? source : source + "/");

// dir is the socket's directory with every link resolved. A source that cannot be resolved refuses.
export function checkSandbox(
  dir: string,
  sources: readonly SandboxSource[],
): readonly ServerRefusal[] {
  const refusals: ServerRefusal[] = [];
  let found = false;
  for (const s of sources) {
    if ("errno" in s) {
      refusals.push({
        code: "socket-in-sandbox",
        values: { dir, source: s.path, errno: s.errno },
      });
    } else if (!found && holds(s.real, dir)) {
      found = true;
      refusals.push({ code: "socket-in-sandbox", values: { dir, source: s.real } });
    }
  }
  return refusals;
}
