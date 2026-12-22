// How a driver reads the options object it is given (#760).

// The names in `names` that `f` reads from Object.prototype through `target` itself: a getter there sees who asks, so a
// read of the same name on any other object, Node's own included, does not count.
export async function inheritedReads(
  target: object,
  names: readonly string[],
  f: () => unknown,
): Promise<string[]> {
  const seen = new Set<string>();
  for (const name of names)
    Object.defineProperty(Object.prototype, name, {
      configurable: true,
      get() {
        if (this === target) seen.add(name);
        return undefined;
      },
      set(value) {
        Object.defineProperty(this, name, {
          value,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      },
    });
  try {
    await f();
  } finally {
    for (const name of names) delete (Object.prototype as unknown as Record<string, unknown>)[name];
  }
  return [...seen].sort();
}

// An instance of a class that has every value as a getter on its prototype, and how often each was read.
export function instanceOf(values: Record<string, unknown>) {
  const reads: Record<string, number> = {};
  class Options {}
  for (const [name, value] of Object.entries(values)) {
    reads[name] = 0;
    Object.defineProperty(Options.prototype, name, {
      get() {
        reads[name] = (reads[name] as number) + 1;
        return value;
      },
    });
  }
  const once = Object.fromEntries(Object.keys(values).map((k) => [k, 1]));
  return { options: new Options() as never, reads, once };
}
