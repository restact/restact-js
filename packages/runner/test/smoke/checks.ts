// Shared by the Deno, Bun and workerd smokes. No node: imports and no test framework: it must run on each.
import type { Runner } from "../../src/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const D = 30_000;
const verb = (body: string) => `function invoke(input) { ${body} }`;

// `probe` and `probeSha` are test/fixtures/wasm/probe.wasm and its artifacts.json hash; each runtime loads them its own way.
// `handler` and `handlerSha` are http-handler.wasm and its hash: the HTTP frame (mode 0x03) runs in process on each runtime.
export async function smoke(
  r: Runner,
  probe: Uint8Array,
  probeSha: string,
  handler: Uint8Array,
  handlerSha: string,
  expectAsyncImports: boolean,
): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) => {
    log.push(`${pass ? "ok" : "FAIL"} ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  };

  const v = await r.validate(verb("return input"));
  check("validate", v.ok, v);

  const i = await r.invoke(verb("return 'hi ' + input"), enc.encode("there"), { deadlineMs: D });
  check("invoke round trip", i.ok && dec.decode(i.value) === "hi there", i);

  // Not a tail call: the guest must grow the wasm stack until the host reports exhaustion.
  const so = await r.invoke(
    "function f(n){return f(n+1)+1} function invoke(){return String(f(0))}",
    enc.encode(""),
    { deadlineMs: D },
  );
  check("stack overflow is memory-limit", !so.ok && so.error.code === "memory-limit", so);

  const after = await r.invoke(verb("return 'up'"), enc.encode(""), { deadlineMs: D });
  check("call after overflow works", after.ok && dec.decode(after.value) === "up", after);

  // ADR 0003 amendment (#15): the runner reports asyncImports where the engine has JSPI. Each runtime pins its own
  // expectation. Where it is true, a verb's object imports may return promises.
  check(`asyncImports is ${expectAsyncImports}`, r.asyncImports === expectAsyncImports, {
    asyncImports: r.asyncImports,
  });
  if (r.asyncImports) {
    const held = new Map<string, unknown>();
    const object = {
      path: () => Promise.resolve("smoke/obj"),
      get: (n: string) => Promise.resolve(held.get(n)),
      set: async (n: string, v: unknown) => void held.set(n, v),
    };
    const o = await r.invoke(
      verb(
        "var b = obj.get('n'); obj.set('n', 7); return JSON.stringify([obj.path(), b, obj.get('n')]);",
      ),
      enc.encode(""),
      { deadlineMs: D, imports: { object } } as never,
    );
    check(
      "object imports that return promises: path, get and set, and the stored value reads back",
      o.ok && dec.decode(o.value) === '["smoke/obj",null,7]' && held.has("n"),
      o,
    );
  }

  const w = r.wasmVerbs;
  const c = await w.compile(probe, { recompile: false });
  check(
    "wasm compile hash matches artifacts.json",
    c.ok && c.value.artifactSha256 === probeSha,
    c.ok ? c.value.artifactSha256 : c.error,
  );
  if (!c.ok) return log;
  const call = {
    expectedSha256: c.value.artifactSha256,
    fuel: 50_000_000,
    memoryBytes: 4 << 20,
    deadlineMs: D,
  };
  // First input byte picks the probe's behaviour: 0 echoes the rest, 1 loops forever.
  const e = await w.invoke(c.value.artifact, Uint8Array.of(0, ...enc.encode("hi")), call);
  check("wasm echo", e.ok && dec.decode(e.value) === "hi", e);
  const l = await w.invoke(c.value.artifact, Uint8Array.of(1), { ...call, fuel: 1_000_000 });
  check("wasm loop is cpu-budget", !l.ok && l.error.code === "cpu-budget", l);

  // #44: both growth patterns complete at the in-process ceiling, and the isolate then serves the next run.
  check(
    "the in-process ceiling is 16 MiB",
    w.maxMemoryBytes === 16 * 1024 * 1024,
    w.maxMemoryBytes,
  );
  const grow = { ...call, memoryBytes: w.maxMemoryBytes, fuel: 10_000_000_000 };
  // The probe returns its final memory.size (u32 LE); 256 pages is the 16 MiB ceiling, so the growth really got there.
  const pages = (o: { ok: boolean; value?: Uint8Array }) =>
    o.ok && o.value?.length === 4
      ? new DataView(o.value.buffer, o.value.byteOffset, 4).getUint32(0, true)
      : -1;
  const g10 = await w.invoke(c.value.artifact, Uint8Array.of(10), grow);
  check(
    "wasm grows a page at a time from 127 pages to the in-process ceiling and returns",
    pages(g10) === 256,
    g10,
  );
  const g9 = await w.invoke(c.value.artifact, Uint8Array.of(9), grow);
  check(
    "wasm grows by memory.size + 1, then a page, to the in-process ceiling and returns",
    pages(g9) === 256,
    g9,
  );
  const next = await w.invoke(c.value.artifact, Uint8Array.of(0, ...enc.encode("hi")), call);
  check("the isolate serves the next run", next.ok && dec.decode(next.value) === "hi", next);

  const h = await w.compile(handler, { recompile: false });
  check(
    "http-handler compile hash matches artifacts.json",
    h.ok && h.value.artifactSha256 === handlerSha,
    h.ok ? h.value.artifactSha256 : h.error,
  );
  if (h.ok) {
    // Op 0 returns request.method(); the import is the embedder's, and only a mode 0x03 frame supplies it.
    const m = await w.invoke(h.value.artifact, Uint8Array.of(0), {
      ...call,
      expectedSha256: h.value.artifactSha256,
      http: true,
      imports: { request: { method: () => "PATCH" } },
    } as never);
    check("wasm http frame sees the request method", m.ok && dec.decode(m.value) === "PATCH", m);
  }
  log.push(`probe ${c.value.artifactSha256}`);
  return log;
}
