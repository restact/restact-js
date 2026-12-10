// What is particular to a pool whose slots are child processes (Deno and Bun): how many it starts, that none outlives
// its host or the pool, and the permission Deno needs to start one. Each case holds or intercepts something, and says
// so in its check, so a cell that stops observing fails instead of passing.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { childCommand } from "../../src/node/childproc.ts";
import { createPool } from "../../src/node/index.ts";
import {
  alive,
  busyChildren,
  childrenOf,
  deno,
  sleep,
  startScript,
  survivors,
  waitChildren,
} from "./child-proc.ts";

const enc = new TextEncoder();
const hold = { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } };
const heldVerb = "function invoke(input) { return compose('v', ''); }";

type Pool = ReturnType<typeof createPool>;

export async function childPoolSmoke(): Promise<string[]> {
  const log: string[] = [];
  const check = (name: string, pass: boolean, detail: unknown) =>
    log.push(`${pass ? "ok" : "FAIL"} pool ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);

  // Calls that never finish fill every slot the pool will start; the processes counted are its whole fleet.
  const fleet = async (pool: Pool, calls: number): Promise<number> => {
    const stop = new AbortController();
    const pending = Array.from({ length: calls }, () =>
      pool.invoke(heldVerb, enc.encode(""), {
        deadlineMs: 60_000,
        imports: hold,
        signal: stop.signal,
      }),
    );
    // The count has to stop growing, not only reach a number: a pool that keeps starting slots fails here.
    await waitChildren((c) => c.length >= 1, 20_000);
    let peak = 0;
    let steady = 0;
    for (let i = 0; i < 100 && steady < 20; i++) {
      await sleep(100);
      const n = childrenOf().length;
      steady = n === peak ? steady + 1 : 0;
      peak = Math.max(peak, n);
    }
    stop.abort();
    await Promise.allSettled(pending);
    return peak;
  };

  // The default is the thread pool's 9, so a depth-8 composition tree fits.
  {
    const pool = createPool({});
    const peak = await fleet(pool, 12);
    check("the default maxWorkers is 9 processes, as on Node", peak === 9, { peak });
    await pool.close();
  }
  {
    const pool = createPool({ size: 1, maxWorkers: 3 });
    const peak = await fleet(pool, 8);
    check("an explicit maxWorkers still sets the number of processes", peak === 3, { peak });
    await pool.close();
  }

  // The largest input the core accepts, read by the child inside a one-second deadline: a read that rescans its buffer
  // per chunk costs seconds there.
  {
    const pool = createPool({ size: 1, maxWorkers: 1 });
    const warm = await pool.invoke("function invoke(i) { return 'w'; }", enc.encode(""), {
      deadlineMs: 30_000,
    });
    const t = Date.now();
    const o = await pool.invoke(
      "function invoke(i) { return String(i.length); }",
      new Uint8Array(12 * 1024 * 1024),
      { deadlineMs: 1_000 },
    );
    const text = o.ok ? new TextDecoder().decode(o.value) : undefined;
    check(
      "a 12 MiB input is read inside a one-second deadline",
      warm.ok && o.ok && text === String(12 * 1024 * 1024),
      { warm, o, ms: Date.now() - t },
    );
    await pool.close();
  }

  // close() leaves no process behind, busy or idle.
  {
    const pool = createPool({ size: 2, maxWorkers: 3 });
    const stop = new AbortController();
    // Two held calls: a pool starts a process for a call, not ahead of one.
    const busy = Promise.all(
      [0, 1].map(() =>
        pool
          .invoke(heldVerb, enc.encode(""), {
            deadlineMs: 10_000,
            imports: hold,
            signal: stop.signal,
          })
          .catch(() => {}),
      ),
    );
    const seen = (await waitChildren((c) => c.length >= 2, 20_000)) ?? [];
    check(
      "the pool started its processes before close (the cell observes them)",
      seen.length >= 2,
      {
        seen,
      },
    );
    await pool.close();
    stop.abort();
    await busy;
    const left = await survivors(seen, 2_000);
    check("close() ends every process the pool started", left.length === 0, { seen, left });
  }

  // The host dies while a child spins: the child ends itself. The harness is a separate process that is killed with
  // SIGKILL, so no exit handler or stdin close can help the child; only a watchdog inside the child can.
  {
    const h = startScript("watchdog-parent.ts");
    const kids: number[] = [];
    try {
      const end = Date.now() + 60_000;
      while (Date.now() < end && !/^PIDS /m.test(h.stdout())) await sleep(50);
      const line = /^PIDS ([\d,]+)$/m.exec(h.stdout());
      kids.push(...(line?.[1] ?? "").split(",").filter(Boolean).map(Number));
      const [spinning] = await busyChildren(4_000, h.child.pid);
      check(
        "the host left a child spinning before it was killed (the cell observes the runaway)",
        kids.length >= 1 && kids.every(alive) && spinning !== undefined,
        { out: h.stdout(), err: h.stderr().slice(0, 400), kids, spinning },
      );
      h.child.kill("SIGKILL");
      await h.exited;
      const left = await survivors(kids, 2_000);
      check(
        "a child ends within 2 s of its host being killed",
        kids.length > 0 && left.length === 0,
        {
          kids,
          left,
        },
      );
    } finally {
      for (const p of kids)
        try {
          process.kill(p, "SIGKILL");
        } catch {}
      h.child.kill("SIGKILL");
    }
  }

  // Deno only (Bun has no permission model): without --allow-run for its own binary the host cannot start a slot, and
  // says which flag to pass. The same probe with the flag answers, so the flag is the only difference.
  if (deno) {
    const probe = async (run: boolean) => {
      const p = startScript("permission-probe.ts", [], run ? "least" : "none");
      const timer = setTimeout(() => p.child.kill("SIGKILL"), 30_000);
      const code = await p.exited;
      clearTimeout(timer);
      const m = /^RESULT (.*)$/m.exec(p.stdout());
      const r = m ? (JSON.parse(m[1] as string) as { ok: boolean; texts: string[] }) : undefined;
      return { code, r, err: p.stderr().slice(0, 400) };
    };
    const granted = await probe(true);
    check(
      "a pool answers with only --allow-env=JCO_DEBUG and --allow-run=<deno binary>",
      granted.r?.ok === true,
      granted,
    );
    const denied = await probe(false);
    const text = (denied.r?.texts ?? []).concat(denied.err).join("\n");
    check(
      "without --allow-run the pool fails and names --allow-run=<deno binary>",
      denied.r !== undefined && denied.r.ok === false && /--allow-run=/.test(text),
      denied,
    );

    // A deno.json above the package must not reach a slot. The probe resolves its one import only through the deno.json
    // beside it, so a command that lets the config in prints the marker; the control drops --no-config and must print it.
    const probe2 = fileURLToPath(new URL("../fixtures/child-config/probe.js", import.meta.url));
    const [bin, args] = childCommand({ memoryCeiling: 0, maxTicks: undefined }, probe2);
    const run = (a: string[]) => spawnSync(bin, a, { encoding: "utf8", env: {}, timeout: 30_000 });
    const withFlag = run(args);
    const control = run(args.filter((a) => a !== "--no-config"));
    check(
      "a slot starts with --no-config, so a deno.json above the package does not apply",
      !withFlag.stdout.includes("config applied") && withFlag.status !== 0,
      { status: withFlag.status, out: withFlag.stdout, err: withFlag.stderr.slice(0, 300) },
    );
    check(
      "without --no-config the same probe reads that deno.json (the cell observes the config)",
      control.stdout.includes("config applied"),
      { status: control.status, out: control.stdout, err: control.stderr.slice(0, 300) },
    );
  }
  return log;
}
