// The composition and core scenarios of the hosted run (G2 and G3). Each takes a driver (or the core's factories) and returns
// a verdict; nothing here reads a request, a binding or a clock of the platform. No cloudflare: and no node: import.

export type Fn = (...a: unknown[]) => unknown;
export type Outcome =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: { code: string; message: string } };
export type Runner = {
  invoke(source: string, input: Uint8Array, opts: Record<string, unknown>): Promise<Outcome>;
};
export type Verdict = { status: "pass" | "fail"; message: string };
export type CoreDeps = {
  createCore(o: Record<string, unknown>): unknown;
  memoryStore(): unknown;
};

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body: string) => `function invoke(input) { ${body} }`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pass = (message: string): Verdict => ({ status: "pass", message });
const fail = (message: string): Verdict => ({ status: "fail", message });
const text = (o: Outcome) => (o.ok ? dec.decode(o.value) : "error " + o.error.code);

type Call = { remainingMs: number };
type Imports = {
  compose: { invoke: (v: string, i: Uint8Array, call: Call) => Promise<Uint8Array> };
};

// A tree of nested composes as the core makes them: every frame carries the root's token, the inner ones marked nested.
function nested(d: Runner, root: string, depth: number, seen: number[]) {
  const level = (n: number): Imports => ({
    compose: {
      invoke: async (_v, _i, call) => {
        seen.push(call.remainingMs);
        const o = await d.invoke(
          verb(n < depth ? "return compose('v', '')" : "return 'leaf'"),
          enc.encode(""),
          {
            deadlineMs: call.remainingMs,
            imports: level(n + 1),
            tree: { token: root, nested: true },
          },
        );
        if (!o.ok) throw o.error;
        return o.value;
      },
    },
  });
  return (deadlineMs: number) =>
    d.invoke(verb("return compose('v', '')"), enc.encode(""), {
      deadlineMs,
      imports: level(1),
      tree: { token: root },
    });
}

async function depth8(d: Runner, token: () => string): Promise<Verdict> {
  const seen: number[] = [];
  const o = await nested(d, token(), 8, seen)(20_000);
  const shrinks = seen.every((s, i) => i === 0 || s < (seen[i - 1] ?? 0));
  return text(o) === "leaf" && seen.length === 8 && shrinks
    ? pass("depth 8 returned the leaf and remainingMs shrank")
    : fail(`depth 8: ${text(o)}, ${seen.length} composes, remainingMs ${seen.join()}`);
}

async function two(d: Runner, token: () => string): Promise<Verdict> {
  const names: string[] = [];
  const o = await d.invoke(
    verb("var a = compose('a', ''); var b = compose('b', ''); return a + b;"),
    enc.encode(""),
    {
      deadlineMs: 20_000,
      tree: { token: token() },
      imports: {
        compose: {
          invoke: async (v: string) => {
            names.push(v);
            return enc.encode(`<${v}>`);
          },
        },
      },
    },
  );
  return text(o) === "<a><b>" && names.join() === "a,b"
    ? pass("two composes in a row answered in order")
    : fail(`two composes: ${text(o)} after ${names.join()}`);
}

// Waits of the parent-lost drop: the parent reaching compose, the child's first log after it, and the spin before the drop.
// A cold isolate takes about a second, so the drop is timed from the child's start, never from the call's.
export type ParentLostWait = { composeWaitMs: number; childStartWaitMs: number; spinMs: number };
export const PARENT_LOST: ParentLostWait = {
  composeWaitMs: 20_000,
  childStartWaitMs: 5_000,
  spinMs: 800,
};

// The child's deadline counts from its invoke, cold start included, so it must outlast the longest wait for its first log.
export const childDeadlineMs = (w: ParentLostWait) => w.childStartWaitMs + w.spinMs + 2_500;

// Resolves when p does, when ms pass or when stop does, and leaves no timer behind.
async function within(p: Promise<void>, ms: number, stop: Promise<void>): Promise<void> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, stop, new Promise<void>((r) => (t = setTimeout(r, ms)))]);
  } finally {
    clearTimeout(t);
  }
}

// The root is dropped while its child spins: the parent ends as timeout promptly after the drop, the child ends soon after
// the root settles, and the next call is served.
export async function parentLost(
  d: Runner,
  token: () => string,
  wait: ParentLostWait = PARENT_LOST,
): Promise<Verdict> {
  const root = token();
  const drop = new AbortController();
  const childMs = childDeadlineMs(wait);
  let child: Promise<Outcome> | undefined;
  let childEnded = 0;
  let composed!: () => void;
  let spinning!: () => void;
  let parentDone!: () => void;
  let over = false;
  const reachedCompose = new Promise<void>((r) => (composed = r));
  const childStarted = new Promise<void>((r) => (spinning = r));
  const parentSettled = new Promise<void>((r) => (parentDone = r));
  // Each wait is bounded and ends early if the parent settles by itself, so nothing here can hang or outlast the call.
  let droppedAt = 0;
  const dropper = (async () => {
    await within(reachedCompose, wait.composeWaitMs, parentSettled);
    if (child !== undefined) await within(childStarted, wait.childStartWaitMs, parentSettled);
    await within(new Promise<void>(() => {}), wait.spinMs, parentSettled);
    if (over) return;
    droppedAt = performance.now();
    drop.abort();
  })();
  const parent = await d.invoke(verb("return compose('v', '')"), enc.encode(""), {
    deadlineMs: wait.composeWaitMs + childMs + 10_000,
    signal: drop.signal,
    tree: { token: root },
    imports: {
      compose: {
        invoke: async () => {
          child = d.invoke(verb("console.log('up'); for (;;) {}"), enc.encode(""), {
            deadlineMs: childMs,
            onLog: () => spinning(),
            tree: { token: root, nested: true },
          });
          void child.then(() => {
            childEnded = performance.now();
          });
          composed();
          const o = await child;
          if (!o.ok) throw o.error;
          return o.value;
        },
      },
    },
  });
  const settled = performance.now();
  over = true;
  parentDone();
  await dropper;
  if (child === undefined)
    return fail("the parent never started its child: " + JSON.stringify(parent));
  const ms = Math.round(settled - droppedAt);
  if (droppedAt === 0 || parent.ok || parent.error.code !== "timeout" || ms >= 1_800)
    return fail(
      `the parent: ${JSON.stringify(parent)}, ${droppedAt === 0 ? "ended before the drop" : ms + " ms after the drop"}`,
    );
  const c = await child;
  const after = Math.round(childEnded - settled);
  if (c.ok || after > 1_000)
    return fail(`the child: ${c.ok ? "ok" : c.error.code}, ${after} ms after the root`);
  const next = await d.invoke(verb("return 'up'"), enc.encode(""), {
    deadlineMs: 20_000,
    tree: { token: token() },
  });
  return text(next) === "up"
    ? pass(
        `the parent ended ${ms} ms after the drop, the child ${after} ms after it, and the next call answered`,
      )
    : fail("the next call after a lost parent: " + text(next));
}

// Depth 8 while the other anonymous slot holds a root that never ends on its own.
async function depth8Busy(d: Runner, token: () => string): Promise<Verdict> {
  const stop = new AbortController();
  let busyEnded = false;
  const busy = d
    .invoke(verb("for (;;) {}"), enc.encode(""), {
      deadlineMs: 60_000,
      signal: stop.signal,
      tree: { token: token() },
    })
    .finally(() => {
      busyEnded = true;
    });
  try {
    // The busy root is admitted before the tree below starts, so the tree has to find the other slot.
    await sleep(300);
    const v = await depth8(d, token);
    return busyEnded ? fail("the busy root ended before the tree did") : v;
  } finally {
    stop.abort();
    await busy;
  }
}

export const composeScenarios: Record<
  string,
  (d: Runner, token: () => string) => Promise<Verdict>
> = {
  depth8,
  two,
  "parent-lost": parentLost,
  "depth8-busy": depth8Busy,
};

// G3: the core over a memory store, composing through the same driver. Frames at depths 0 to 7 answer 200 with the leaf;
// a ninth frame is refused 508. A frame's wall spans the frames below it, so each takes the maximum.
export async function coreDepth8(runner: object, core: CoreDeps): Promise<Verdict> {
  const m = core.memoryStore() as { objects: unknown; verbs: unknown; artifacts: unknown };
  const c = core.createCore({
    basePath: "/restact",
    runner,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: {
      configured: false,
      identityFields: [],
      challenge: "none",
      authenticate: async () => ({
        principal: { sub: null, roles: [], groups: [], scopes: [], claims: new Map() },
      }),
    },
    etagKey: crypto.getRandomValues(new Uint8Array(32)),
    requestTimeoutMs: 120_000,
  }) as { fetch(req: Request, host: unknown, path: string): Promise<Response> };
  const send = (method: string, path: string, body: string, ct?: string) => {
    const target = "/restact/v1" + path;
    return c.fetch(
      new Request("http://localhost" + target, {
        method,
        body,
        ...(ct === undefined ? {} : { headers: { "content-type": ct } }),
      }),
      {},
      target,
    );
  };
  const deploy = async (prefix: string, n: number) => {
    for (let i = 0; i < n; i++) {
      const last = i === n - 1;
      const next = `${prefix}${i + 1}:v`;
      const q = [
        `verb=${encodeURIComponent(`${prefix}${i}:v`)}`,
        "kind=action",
        ...(last ? [] : [`calls=${encodeURIComponent(next)}`]),
        "wall_ms=30000",
      ].join("&");
      const res = await send(
        "POST",
        `/modules?${q}`,
        verb(last ? "return 'leaf'" : `return compose('${next}', input)`),
        "text/javascript",
      );
      if (res.status !== 201) return `deploying ${prefix}${i}:v answered ${res.status}`;
    }
    return undefined;
  };
  const eight = await deploy("e", 8);
  if (eight) return fail(eight);
  const nine = await deploy("n", 9);
  if (nine) return fail(nine);
  const ok = await send("POST", "/e0:v", "x");
  const okText = await ok.text();
  if (ok.status !== 200 || okText !== "leaf")
    return fail(`a chain of 8 frames answered ${ok.status} ${okText.slice(0, 120)}`);
  const deep = await send("POST", "/n0:v", "x");
  await deep.text();
  return deep.status === 508
    ? pass("8 frames answered 200 with the leaf and a ninth was refused 508")
    : fail("a chain of 9 frames answered " + deep.status);
}
