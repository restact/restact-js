// The silence checks give their looping call a deadline long enough to cover an executor's start. On the process pool
// every executor runs one job and the suite's warm-up takes one per slot, so the timed call waits on a child start and
// the deadline runs meanwhile. The fakes here delay the verb's start the same way. Deadline accuracy belongs to the p1
// checks; these two only need a tick before the settle and none after it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as checks from "../src/contract/checks.ts";
import { SILENCE_DEADLINE_MS } from "../src/contract/checks.ts";
import type { ContractCall, ContractDriver, ContractOutcome } from "../src/contract/index.ts";
import { contractChecks } from "../src/contract/index.ts";

const START_MS = 1_000; // the child start; well under SILENCE_DEADLINE_MS (5,000)
const TICK_MS = 20;
const STRAY_MS = 3_000; // how long the leaky fake keeps serving after the settle; longer than the checks' watch

type Mode = "good" | "leaky" | "inert";
type Seen = { deadlineMs: number; outcome?: ContractOutcome<Uint8Array>; ticks: number };

const enc = new TextEncoder();
const timeout = (): ContractOutcome<Uint8Array> => ({
  ok: false,
  error: { code: "timeout", message: "deadline exceeded", minted: true },
});

// One executor start delays every looping call by START_MS, and the delay counts against the call's deadline. A warm-up
// guest ("return 1") answers at once, as a started executor does.
function makeFake(mode: Mode) {
  const looping: Seen[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const driver: ContractDriver = {
    preempts: true,
    asyncImports: true,
    async validate() {
      return { ok: true, value: undefined };
    },
    invoke(source: string, _input: Uint8Array, opts: ContractCall) {
      if (source.includes("return 1")) {
        return Promise.resolve<ContractOutcome<Uint8Array>>({ ok: true, value: enc.encode("1") });
      }
      const seen: Seen = { deadlineMs: opts.deadlineMs, ticks: 0 };
      looping.push(seen);
      const viaImport = source.includes("compose(");
      const tick = () => {
        seen.ticks++;
        if (viaImport) {
          void opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: 1 });
        } else {
          opts.onLog?.({ stream: "log", level: "info", line: "x", truncated: false });
        }
      };
      return new Promise<ContractOutcome<Uint8Array>>((resolve) => {
        const t0 = Date.now();
        const at = (ms: number, fn: () => void) => {
          const t = setTimeout(() => {
            timers.delete(t);
            fn();
          }, ms);
          timers.add(t);
        };
        const settle = () => {
          seen.outcome = timeout();
          resolve(seen.outcome);
        };
        at(opts.deadlineMs, settle);
        const pump = () => {
          const elapsed = Date.now() - t0;
          const settled = seen.outcome !== undefined;
          if (mode === "inert") return;
          if (!settled && elapsed < opts.deadlineMs) tick();
          // The leaky driver keeps serving the verb after its call has ended.
          else if (mode === "leaky" && elapsed < opts.deadlineMs + STRAY_MS) tick();
          else return;
          at(TICK_MS, pump);
        };
        at(START_MS, pump);
      });
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
  return { make: () => driver, looping };
}

const ids = ["p3-no-import-after-settle", "p3-no-log-after-settle"] as const;
const check = (id: string) => {
  const c = contractChecks.find((x) => x.id === id);
  assert.ok(c, `no check has the id ${id}`);
  return c;
};

describe("the silence checks and an executor that is still starting", { concurrency: true }, () => {
  for (const id of ids) {
    test(`${id} passes on a driver whose verb starts ${START_MS} ms into the call`, {
      timeout: 30_000,
    }, async () => {
      const f = makeFake("good");
      const r = await check(id).run(f.make, { concurrency: 2 });
      assert.equal(r.status, "pass", r.message);
      const subject = f.looping.at(-1);
      assert.ok(subject, "the check made a looping call: the fake saw it");
      assert.ok(
        subject.deadlineMs >= SILENCE_DEADLINE_MS,
        `the looping call's deadline ${subject.deadlineMs} ms covers a start; expected at least ${SILENCE_DEADLINE_MS}`,
      );
      // The verb loops, so the call ends by its deadline: the settle the checks read is a timeout.
      assert.equal(subject.outcome?.ok, false);
      assert.equal(subject.outcome?.ok === false && subject.outcome.error.code, "timeout");
      assert.ok(subject.ticks >= 1, "the verb ran before the settle");
    });

    test(`${id} still fails a driver that keeps serving after the settle`, {
      timeout: 30_000,
    }, async () => {
      const f = makeFake("leaky");
      const r = await check(id).run(f.make, { concurrency: 2 });
      assert.equal(r.status, "fail", r.message);
      const subject = f.looping.at(-1);
      assert.ok(subject?.outcome, "the leaky fake's call settled");
      assert.ok(subject.ticks >= 1, "the leaky fake served the verb: the guard saw stray activity");
    });

    test(`${id} still fails a driver that never runs the verb`, { timeout: 30_000 }, async () => {
      const f = makeFake("inert");
      const r = await check(id).run(f.make, { concurrency: 2 });
      assert.equal(r.status, "fail", r.message);
      assert.equal(f.looping.at(-1)?.ticks, 0, "the inert fake never ticked");
    });
  }
});

// A wait is its limit plus 1 s plus 5 s (checks.ts, README). The silence call's limit is SILENCE_DEADLINE_MS, so a driver
// that settles it as a timeout 2 s late is judged on its bound, not reported as hung.
describe("the silence call's backstop", () => {
  const LATE_MS = SILENCE_DEADLINE_MS + 2_000;

  test("SILENCE_BACKSTOP_MS is the silence deadline plus 6 s", () => {
    const named = (checks as Record<string, unknown>).SILENCE_BACKSTOP_MS;
    assert.equal(named, SILENCE_DEADLINE_MS + 6_000);
  });

  for (const id of ids) {
    test(`${id} fails a call that settles as a timeout ${LATE_MS} ms in, as late, not as hung`, {
      timeout: 30_000,
    }, async () => {
      const timers = new Set<ReturnType<typeof setTimeout>>();
      let looped = 0;
      const driver: ContractDriver = {
        preempts: true,
        asyncImports: true,
        async validate() {
          return { ok: true, value: undefined };
        },
        invoke(source: string) {
          if (source.includes("return 1")) {
            return Promise.resolve<ContractOutcome<Uint8Array>>({
              ok: true,
              value: enc.encode("1"),
            });
          }
          looped++;
          return new Promise<ContractOutcome<Uint8Array>>((resolve) => {
            const t = setTimeout(() => resolve(timeout()), LATE_MS);
            timers.add(t);
          });
        },
        async close() {
          for (const t of timers) clearTimeout(t);
          timers.clear();
        },
      };
      const r = await check(id).run(() => driver, { concurrency: 2 });
      assert.equal(looped, 1, "the fake saw the silence call");
      assert.equal(r.status, "fail", r.message);
      assert.doesNotMatch(
        r.message,
        /no settle within/,
        "a settle at 7 s is late, not hung: " + r.message,
      );
      assert.match(r.message, /timeout/, r.message);
    });
  }
});
