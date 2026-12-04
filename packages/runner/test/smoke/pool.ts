// The pool on Deno and Bun (ADR 0023 section 7): the contract suite over createPool, then the ways a verb is ended at
// its limit, each followed by a check that no executor and no CPU is left behind (a wasm loop gets the timeout check only). Shared by both smokes; the
// Deno one runs it with the permissions its package script lists, and nothing here needs more.
import { readFile } from "node:fs/promises";
import { runContract } from "../../src/contract/index.ts";
import { createPool } from "../../src/node/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body: string) => `function invoke(input) { ${body} }`;
const gen = (name: string) => new URL(`../../gen/${name}`, import.meta.url);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function poolSmoke(): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
  const opts = { size: 2, maxWorkers: 4 };
  // The four cold signal checks need a pool whose loads wait for the gate.
  const gated = (gate: Promise<void>) =>
    createPool({
      ...opts,
      wasm: {
        bytes: async (name: string) => {
          await gate;
          return new Uint8Array(await readFile(gen(name)));
        },
      },
    });

  const p = createPool(opts);
  check("reports preempts", p.preempts === true, p.preempts);

  // Each limit ends the call at its deadline with the right code, and the pool then answers the next call.
  const ends = async (name: string, body: string, code: string, extra: object = {}) => {
    const t0 = performance.now();
    const o = await p.invoke(verb(body), enc.encode(""), { deadlineMs: 1_500, ...extra });
    const ms = Math.round(performance.now() - t0);
    check(`${name} ends as ${code}`, !o.ok && o.error.code === code && ms < 6_000, { o, ms });
    const next = await p.invoke(verb("return 'up'"), enc.encode(""), { deadlineMs: 30_000 });
    check(
      `${name}: the pool serves the next call`,
      next.ok && dec.decode(next.value) === "up",
      next,
    );
  };
  await p.invoke(verb("return ''"), enc.encode(""), { deadlineMs: 30_000 }); // warm
  await ends("a loop", "for (;;) {}", "timeout");
  await ends("a hung import", "return compose('v', '');", "timeout", {
    imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } },
  });
  await ends(
    "a memory bomb",
    "var k = []; for (;;) k.push(new Uint8Array(1 << 20));",
    "memory-limit",
    { deadlineMs: 30_000, heapBytes: 4 << 20 },
  );

  // Ended threads are gone: none is counted lost 1.5 s after a kill, and the process is idle, not spinning.
  const quiet = async (name: string, pool: typeof p) => {
    await sleep(1_500);
    const c0 = process.cpuUsage();
    await sleep(1_000);
    const c1 = process.cpuUsage(c0);
    const cpuMs = Math.round((c1.user + c1.system) / 1000);
    check(
      `${name}: no executor is lost and no CPU is used while idle`,
      pool.executors.lost === 0 && cpuMs < 200,
      { executors: pool.executors, cpuMs },
    );
  };
  await quiet("after a loop, a hung import and a memory bomb", p);

  // A wasm verb that spins is ended by the deadline too, with fuel far past what it can burn first. Its own pool, so
  // a thread that outlives the kill is not blamed on the script kills above.
  await p.close();
  const wp = createPool(opts);
  const probe = new Uint8Array(
    await readFile(new URL("../fixtures/wasm/probe.wasm", import.meta.url)),
  );
  const compiled = await wp.wasmVerbs.compile(probe, { recompile: false });
  check("wasm probe compiles", compiled.ok, compiled);
  if (compiled.ok) {
    const t0 = performance.now();
    const o = await wp.wasmVerbs.invoke(compiled.value.artifact, Uint8Array.of(1), {
      expectedSha256: compiled.value.artifactSha256,
      fuel: 10_000_000_000,
      memoryBytes: 4 << 20,
      deadlineMs: 1_500,
    });
    const ms = Math.round(performance.now() - t0);
    check("a wasm loop ends as timeout", !o.ok && o.error.code === "timeout" && ms < 6_000, {
      o,
      ms,
    });
    // terminate() does not stop a looping wasm thread on Deno and Bun (restact-js #487; Bun upstream oven-sh/bun#44886),
    // so the idle check is skipped; Bun's contract run also logs a slot-lost event during p1-wasm-invoke-loop, a warning only.
    log.push(
      "SKIP pool after a wasm loop: idle CPU and lost slots, terminate() leaves the thread spinning (#487)",
    );
  }
  await wp.close();

  const report = await runContract(() => createPool(opts), { makeGated: gated });
  for (const r of report.results)
    if (r.status !== "pass") log.push(`FAIL pool contract ${r.message}`);
  check(
    "contract suite passes",
    report.ok && report.results.every((r) => r.status === "pass"),
    report.results.filter((r) => r.status !== "pass").map((r) => [r.id, r.status]),
  );
  log.push(
    `pool contract ${report.results.filter((r) => r.status === "pass").length}/${report.results.length}`,
  );
  return log;
}
