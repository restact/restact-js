// The L1 retire hook (ADR 0026 section 7; #336). abortIsolate runs inside the child, and a child's own reply says nothing
// reliable about whether it happened, so the end is observed from this side: after retire() a probe asks the loader for
// the same id with a getCode callback that sets a mark. The platform runs getCode only when it creates an isolate, so
// the mark means the old isolate is gone (an assumption about the platform, to be checked by a hosted measurement).
// Anything else, expiry included, rejects with a fixed text: the executor
// quarantines the id. This module imports nothing from cloudflare:; the loader and the code factory are injected.

/** Gap between probes, and the bound on the whole hook. The slot stays busy until the hook settles. */
const PROBE_EVERY_MS = 25;
const BOUND_MS = 2000;
/** Every entrypoint the hook makes, so a stuck old isolate cannot burn more than this per call. */
const CPU_MS = 50;
// Never the abort message, which the executor reads as proof of an end.
const NOT_OBSERVED = "the isolate was not observed to end";

type Entrypoint = {
  run(frame: Uint8Array, fwd: unknown, opts: unknown): unknown;
  retire(): unknown;
};
type Stub = { getEntrypoint(name: string, options: { limits: { cpuMs: number } }): Entrypoint };
type Loader = { get(id: string, getCode: () => unknown): Stub };

// The probe's forwarder: the old isolate may still be alive, and it must never reach a bridge.
const NO_BRIDGE = {
  call(): never {
    throw new Error("no bridge");
  },
  log(): never {
    throw new Error("no bridge");
  },
  poll(): never {
    throw new Error("no bridge");
  },
};

export function createRetire(o: {
  loader: Loader;
  code(kind: string): unknown;
}): (id: string, stub: unknown) => Promise<void> {
  return async (id, stub) => {
    // Read at call time so fake timers drive it.
    const start = Date.now();
    const left = () => BOUND_MS - (Date.now() - start);
    // Rejects once the bound is spent, whatever the awaited work does.
    const bounded = <T>(p: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(NOT_OBSERVED)), Math.max(0, left()));
        p.then(
          (v) => {
            clearTimeout(t);
            resolve(v);
          },
          (e: unknown) => {
            clearTimeout(t);
            reject(e);
          },
        );
      });
    // Capped at what is left, so no pause timer outlives the bound.
    const pause = (ms: number) =>
      new Promise<void>((r) => setTimeout(r, Math.max(0, Math.min(ms, left()))));

    const kind = id.slice(0, id.indexOf(":"));
    let marked = false;
    let setMark: () => void = () => {};
    // Resolves when getCode runs, so a slow probe run cannot hide a fresh isolate.
    const mark = new Promise<void>((r) => {
      setMark = r;
    });
    try {
      const entry = (stub as Stub).getEntrypoint("Runner", { limits: { cpuMs: CPU_MS } });
      // Its reply and its error are both ignored: only the mark proves anything.
      await bounded(Promise.resolve(entry.retire()).catch(() => undefined));
      for (;;) {
        if (left() <= 0) throw new Error(NOT_OBSERVED);
        const probe = o.loader
          .get(id, () => {
            marked = true;
            setMark();
            return (o.code(kind) as () => unknown)();
          })
          .getEntrypoint("Runner", { limits: { cpuMs: CPU_MS } });
        // The old isolate answers or fails; a fresh one runs getCode first. What the child says is dropped.
        await bounded(
          Promise.race([
            Promise.resolve(probe.run(new Uint8Array(0), NO_BRIDGE, { kind: "-" })).then(
              () => undefined,
              () => undefined,
            ),
            mark,
          ]),
        );
        if (marked) return;
        await pause(PROBE_EVERY_MS);
      }
    } catch {
      // A throw from the loader or an entrypoint, or the bound: never the underlying text.
      throw new Error(NOT_OBSERVED);
    }
  };
}
