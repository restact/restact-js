// Manual timing of the tick cap and the per-call heap cap: node|deno|bun test/smoke/measure-ticks.ts <ticks,...|default> [heap]; ONLY=<case> limits the cases
// Prints one line per case: runtime, case, maxTicks, wall ms, outcome code. Not part of the test run.
const enc = new TextEncoder();
const cases: Record<string, string> = {
  "while(true)": "while (true) {}",
  "call loop": "function f(n) { return n + 1 } for (var i = 0; ; i = f(i)) {}",
  "native sort loop":
    "var a = []; for (var i = 0; i < 100000; i++) a.push((i * 7919) % 100003); for (;;) a.slice().sort();",
};
const runtime =
  typeof (globalThis as { Deno?: unknown }).Deno !== "undefined"
    ? "deno"
    : typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
      ? "bun"
      : "node";
// Node cannot fetch file: URLs, so it takes the fs-backed entry; the other runtimes use the default source.
const { createRunner } =
  runtime === "node" ? await import("../../src/node/index.ts") : await import("../../src/index.ts");
const ticks = (process.argv[2] ?? "10000")
  .split(",")
  .map((t) => (t === "default" ? undefined : Number(t)));
for (const mt of ticks) {
  for (const [name, body] of Object.entries(cases)) {
    if (process.env.ONLY && process.env.ONLY !== name) continue;
    const r = createRunner({ maxTicks: mt });
    await r.invoke("function invoke(){return ''}", enc.encode(""), { deadlineMs: 30000 });
    const t0 = performance.now();
    const o = await r.invoke(`function invoke(){ ${body} }`, enc.encode(""), {
      deadlineMs: 900_000,
    });
    const ms = Math.round(performance.now() - t0);
    console.log(runtime, name, mt ?? "default", ms, o.ok ? "ok" : o.error.code);
    await r.close();
  }
}
if (process.argv[3] === "heap") {
  const body = "var k = []; for (;;) k.push(new Uint8Array(1 << 20));";
  for (const heapBytes of [undefined, 4 << 20, 2 << 20, 1 << 20]) {
    const r = createRunner();
    await r.invoke("function invoke(){return ''}", enc.encode(""), { deadlineMs: 30000 });
    const t0 = performance.now();
    const o = await r.invoke(`function invoke(){ ${body} }`, enc.encode(""), {
      deadlineMs: 60000,
      heapBytes,
    });
    console.log(
      runtime,
      "heap bomb",
      `heapBytes=${heapBytes ?? "none"}`,
      Math.round(performance.now() - t0),
      o.ok ? "ok" : o.error.code,
    );
    await r.close();
  }
}
process.exit(0);
