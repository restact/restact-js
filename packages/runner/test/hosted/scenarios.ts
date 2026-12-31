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
// The core's own problem body: its code and detail are fixed texts it minted, never a driver's or a tenant's.
async function problemOf(res: Response): Promise<string> {
  try {
    const j = JSON.parse(await res.text()) as { code?: unknown; detail?: unknown };
    const code = typeof j.code === "string" ? j.code.slice(0, 40) : "";
    const detail = typeof j.detail === "string" ? j.detail.slice(0, 160) : "";
    return code || detail ? ` (${code}${detail ? ": " + detail : ""})` : "";
  } catch {
    return "";
  }
}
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

// The parent's deadline passes while its child spins: the parent ends as timeout at its own limit, the child ends soon
// after the root settles, and the next call is served. The parent's deadline covers two cold starts (parent, then child) and
// leaves the child time to run before it; the child's is longer, so only the root's end stops it.
const PARENT_MS = 3_500;
const CHILD_MS = 8_000;
// The least time from the child's call to the parent's deadline: one cold start for the child plus 500 ms of run time.
// Less than that says nothing about a spinning child.
const MIN_CHILD_RUN_MS = 1_500;

async function parentLost(d: Runner, token: () => string): Promise<Verdict> {
  const root = token();
  let child: Promise<Outcome> | undefined;
  let childEnded = 0;
  let childCalledAt = 0;
  const t0 = performance.now();
  const parent = await d.invoke(verb("return compose('v', '')"), enc.encode(""), {
    deadlineMs: PARENT_MS,
    tree: { token: root },
    imports: {
      compose: {
        invoke: async () => {
          childCalledAt = performance.now();
          child = d.invoke(verb("for (;;) {}"), enc.encode(""), {
            deadlineMs: CHILD_MS,
            tree: { token: root, nested: true },
          });
          void child.then(() => {
            childEnded = performance.now();
          });
          const o = await child;
          if (!o.ok) throw o.error;
          return o.value;
        },
      },
    },
  });
  const settled = performance.now();
  const ms = Math.round(settled - t0);
  if (
    parent.ok ||
    parent.error.code !== "timeout" ||
    ms < PARENT_MS - 50 ||
    ms >= PARENT_MS + 1_000
  )
    return fail(`the parent: ${JSON.stringify(parent)} after ${ms} ms`);
  if (child === undefined)
    return fail(`the parent never started its child; it ended after ${ms} ms`);
  const ranMs = Math.round(t0 + PARENT_MS - childCalledAt);
  const c = await child;
  const after = Math.round(childEnded - settled);
  if (ranMs < MIN_CHILD_RUN_MS)
    return fail(
      `the child started late: ${Math.round(childCalledAt - t0)} ms after the parent began, ${ranMs} ms before its deadline of ${PARENT_MS} ms; child ended ${after} ms after the root, ${after <= 1_000 ? "within 1 s" : "not within 1 s"}`,
    );
  if (c.ok || after > 1_000)
    return fail(`the child: ${c.ok ? "ok" : c.error.code}, ${after} ms after the root`);
  const next = await d.invoke(verb("return 'up'"), enc.encode(""), {
    deadlineMs: 20_000,
    tree: { token: token() },
  });
  return text(next) === "up"
    ? pass(
        `the parent ended at ${ms} ms with the child called ${ranMs} ms before its deadline, the child ended ${after} ms after the root, and the next call answered`,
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
// `note` receives a line per deploy and per call, so a refusal can be matched to the driver's call records (#622).
export async function coreDepth8(
  runner: object,
  core: CoreDeps,
  note: (text: string) => void = () => {},
): Promise<Verdict> {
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
    const target = "/restact/act" + path;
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
      const what = `deploy ${prefix}${i}:v`;
      if (res.status !== 201) {
        const why = await problemOf(res);
        note(`${what} answered ${res.status}${why}`);
        return `deploying ${prefix}${i}:v answered ${res.status}${why}`;
      }
      await res.text();
      note(`${what} answered 201`);
    }
    return undefined;
  };
  const eight = await deploy("e", 8);
  if (eight) return fail(eight);
  const nine = await deploy("n", 9);
  if (nine) return fail(nine);
  const ok = await send("POST", "/e0:v", "x");
  const okText = await ok.text();
  note(`call e0:v answered ${ok.status}`);
  if (ok.status !== 200 || okText !== "leaf")
    return fail(`a chain of 8 frames answered ${ok.status} ${okText.slice(0, 120)}`);
  const deep = await send("POST", "/n0:v", "x");
  await deep.text();
  note(`call n0:v answered ${deep.status}`);
  return deep.status === 508
    ? pass("8 frames answered 200 with the leaf and a ninth was refused 508")
    : fail("a chain of 9 frames answered " + deep.status);
}
