// How a Dynamic Workers child wires the plugin imports to its call and to the front (ADR 0026 section 5): shared by the js
// and wr children. No node: imports.
import type { Slot } from "../call.ts";
import { pluginFunctions } from "../plugin.ts";
import type { AsyncImports } from "../runner.ts";

type Imports = Record<string, Record<string, unknown>>;

// The front's tagged reply to a bridge call, read as the pool's worker reads it. A plain object thrown is a refusal the
// guest can catch; an Error is a host failure it cannot. Anything that is not one of the three in-band forms, a
// rejection included, ends as a fixed Error so no text from the front or executor reaches the guest.
function decodeReply(r: unknown, iface: string, fn: string): unknown {
  if (typeof r === "object" && r !== null && !Array.isArray(r)) {
    const { k, v, code, message } = r as Record<string, unknown>;
    if (k === "ok") return v;
    if (k === "refuse" && typeof code === "string" && typeof message === "string")
      throw { code, message };
    if (k === "unsupported")
      throw { code: "unsupported-feature", message: `${iface}.${fn} is not supplied` };
  }
  throw new Error("bridge failed");
}

export function wirePlugin(
  slot: Slot,
  fwd: { call(iface: string, fn: string, args: unknown): Promise<unknown> },
) {
  // What the guest's imports call: each reaches the attached Call, which makes the checks every import makes.
  const plugin: Imports = {};
  for (const [iface, fns] of Object.entries(pluginFunctions)) {
    plugin[`rest-act:plugin/${iface}`] = Object.fromEntries(
      fns.map((fn) => [
        fn,
        async (...args: unknown[]) => {
          if (!slot.call) throw new Error("no invocation is attached");
          return await slot.call.dispatchAsync(iface, fn, args);
        },
      ]),
    );
  }
  // The child holds no deadline of its own, so compose's trailing {remainingMs} is dropped here: the front computes
  // the child's remaining time from its own deadline when it serves compose.
  const forward: AsyncImports = {};
  for (const [iface, fns] of Object.entries(pluginFunctions)) {
    (forward as Imports)[iface] = Object.fromEntries(
      fns.map((fn) => [
        fn,
        async (...a: unknown[]) => {
          let r: unknown;
          try {
            r = await fwd.call(iface, fn, iface === "compose" ? a.slice(0, -1) : a);
          } catch {
            throw new Error("bridge failed"); // the rejection's text is dropped
          }
          return decodeReply(r, iface, fn);
        },
      ]),
    );
  }
  return { plugin, forward };
}
