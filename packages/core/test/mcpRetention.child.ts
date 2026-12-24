// Run by mcpRetention.test.ts under --expose-gc: the heap one /mcp call holds while it waits, over what was held before
// its body was sent (#829). argv[2] names the case.
import { setImmediate as turn } from "node:timers/promises";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { BASE, outOk, stubRunner } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");

const SIZE = 1024 * 1024;

// A JSON array of about `size` bytes of empty objects: each 3 bytes on the wire and an object in the tree.
const dense = (size: number) => `[${"{},".repeat(Math.floor(size / 3))}{}]`;

const message = (params: string, extra = "") =>
  `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":${params}${extra}}`;
const call = (rest: string) => `{"name":"call_action","arguments":{"route":"a:v"${rest}}}`;
// A string id and a path both past 13 characters: V8 copies a shorter slice, and a longer one keeps its whole source.
const PATH = "/pets/fido-the-golden-retriever";
const read = `"name":"get_object","arguments":{"path":"${PATH}"}`;
const input = (n: number) => message(call(`,"input":{"x":${dense(n)}}`));

// `holds` names the step the call is stopped at.
const CASES = {
  run: { holds: "runner", body: input },
  lookup: { holds: "verbs", body: input },
  meta: {
    holds: "runner",
    body: (n: number) =>
      message(`{"name":"call_action","arguments":{"route":"a:v"},"_meta":{"x":${dense(n)}}}`),
  },
  member: {
    holds: "runner",
    body: (n: number) => message(call(""), `,"x":${dense(n)}`),
  },
  object: {
    holds: "objects",
    body: (n: number) =>
      message(`{${read},"_meta":{"x":${dense(n)}}}`).replace(
        '"id":1',
        '"id":"request-0000000000001"',
      ),
  },
} as const;

const which = process.argv[2] as keyof typeof CASES;
const c = CASES[which];
if (!c) throw new Error(`no case ${which}`);

async function settled() {
  for (let i = 0; i < 3; i++) {
    await turn();
    gc?.();
  }
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}

async function held(size: number) {
  let armed = false;
  let reached: () => void = () => {};
  let open: () => void = () => {};
  const arrived = new Promise<void>((f) => {
    reached = f;
  });
  const gate = new Promise<void>((f) => {
    open = f;
  });
  const stop = async (at: string) => {
    if (!armed || at !== c.holds) return;
    reached();
    await gate;
  };
  // Hides `sync`, so the core awaits the store as it awaits a remote one.
  const slow = <S extends object>(store: S, method: string, at: string): S =>
    new Proxy(store, {
      get(tgt, k, rcv) {
        const v = Reflect.get(tgt, k, rcv);
        if (k === "sync") return undefined;
        if (k !== method) return typeof v === "function" ? v.bind(tgt) : v;
        return async (...a: unknown[]) => {
          await stop(at);
          return (v as (...x: unknown[]) => unknown).apply(tgt, a);
        };
      },
    });

  let ran = 0;
  const runner = Object.assign(
    stubRunner(async () => {
      ran++;
      await stop("runner");
      return outOk("out");
    }),
    { preempts: true, heapCap: true },
  );
  const r = rig({
    mcp: true,
    runner,
    verbs: (inner: VerbStore) => slow(inner, "candidates", "verbs"),
    objects: (inner: ObjectStore) => slow(inner, "getObject", "objects"),
  });
  await put(r, "a:v");
  const seeded = await r.call("PUT", PATH, { as: "alice", body: { n: 1 } });
  if (!seeded.ok) throw new Error(`seeding answered ${seeded.status}`);

  const before = await settled();
  armed = true;
  let length = 0;
  // The body is built inside the pull and dropped there, so only the core can be holding it.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(ctl) {
        const bytes = new TextEncoder().encode(c.body(size));
        length = bytes.length;
        ctl.enqueue(bytes);
        ctl.close();
      },
    },
    { highWaterMark: 0 },
  );
  const answer = r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice" },
      body,
      duplex: "half",
    } as RequestInit),
    {},
    null,
  );
  const early = await Promise.race([arrived, answer]);
  if (early)
    throw new Error(`answered before the held step: ${early.status} ${await early.text()}`);
  const during = await settled();
  // Whether the runner had been entered tells the lookup from the run.
  const ranAtSample = ran;
  open();
  const res = await answer;
  const out = (await res.json()) as { result?: { isError?: boolean } };
  if (res.status !== 200 || !out.result || out.result.isError) {
    throw new Error(`the call failed: ${res.status} ${JSON.stringify(out)}`);
  }
  return { length, held: during - before, ranAtSample };
}

// Warm-up, so compiled code is not counted against the figure.
await held(3 * 1024);
process.stdout.write(JSON.stringify(await held(SIZE)));
