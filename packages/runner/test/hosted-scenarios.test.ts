// Tests for the compose scenario parent-lost (#623) against a fake Runner whose every invoke takes about 1 s before the
// verb starts, as a cold isolate does on Cloudflare. Real timers: the scenario reads performance.now and setTimeout.
//
// CONTRACT (test/hosted/scenarios.ts, composeScenarios["parent-lost"](runner, token) -> Promise<Verdict>)
//   The parent's deadlineMs covers two cold starts plus at least 500 ms of child run; the child's deadlineMs is longer than
//   the parent's; the parent ends as code "timeout" at its own deadline, with no abort signal. The elapsed-time bounds
//   follow the parent's deadline constant. A child that started under 500 ms before the parent's deadline, or never started,
//   is a fail whose message says the child started late or never started and gives the measured milliseconds ("<n> ms").
//   The module imports nothing from cloudflare: or node:.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

type Json = Record<string, unknown>;
type Outcome =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: { code: string; message: string } };
const COLD_MS = 1000;
const enc = new TextEncoder();

type Cfg = {
  // Cold delay of a call, by role; "late" makes the parent reach its compose import 200 ms before its deadline.
  parent: number | "late";
  child: number;
};
type Seen = {
  role: "parent" | "child" | "other";
  deadlineMs: number;
  signal: boolean;
  end: string;
};

function fakeRunner(cfg: Cfg) {
  const seen: Seen[] = [];
  const settled = new Map<string, number>();
  const runner = {
    async invoke(source: string, _input: Uint8Array, opts: Json): Promise<Outcome> {
      const tree = opts.tree as { token: string; nested?: boolean };
      const deadlineMs = opts.deadlineMs as number;
      const role = source.includes("compose(")
        ? "parent"
        : source.includes("for (;;)")
          ? "child"
          : "other";
      const rec: Seen = { role, deadlineMs, signal: opts.signal !== undefined, end: "" };
      seen.push(rec);
      const t0 = performance.now();
      const timers: ReturnType<typeof setTimeout>[] = [];
      const wait = (ms: number) => new Promise<void>((r) => timers.push(setTimeout(r, ms)));
      const work = async (): Promise<Outcome> => {
        if (role === "parent") {
          await wait(cfg.parent === "late" ? deadlineMs - 200 : cfg.parent);
          const imports = opts.imports as {
            compose: { invoke: (...a: unknown[]) => Promise<unknown> };
          };
          try {
            const v = await imports.compose.invoke("v", new Uint8Array(), {
              remainingMs: deadlineMs - (performance.now() - t0),
            });
            return { ok: true, value: v as Uint8Array };
          } catch (e) {
            return { ok: false, error: e as { code: string; message: string } };
          }
        }
        await wait(role === "child" ? cfg.child : COLD_MS);
        if (role === "other") return { ok: true, value: enc.encode("up") };
        // The child spins until the root has settled, then ends shortly after, as the host's tree teardown does.
        for (;;) {
          const at = settled.get(tree.token);
          if (at !== undefined && performance.now() - at > 100)
            return { ok: false, error: { code: "aborted", message: "root settled" } };
          await wait(20);
        }
      };
      const out = await Promise.race([
        work(),
        new Promise<Outcome>((r) =>
          timers.push(
            setTimeout(
              () => r({ ok: false, error: { code: "timeout", message: "deadline" } }),
              deadlineMs,
            ),
          ),
        ),
      ]);
      for (const t of timers) clearTimeout(t);
      rec.end = out.ok ? "ok" : out.error.code;
      if (!tree.nested) settled.set(tree.token, performance.now());
      return out;
    },
  };
  return { runner, seen };
}

type Verdict = { status: "pass" | "fail"; message: string };
const SRC = new URL("./hosted/scenarios.ts", import.meta.url);

async function run(cfg: Cfg) {
  const { composeScenarios } = (await import(SRC.href)) as {
    composeScenarios: Record<string, (d: unknown, t: () => string) => Promise<Verdict>>;
  };
  const f = fakeRunner(cfg);
  let n = 0;
  const t0 = performance.now();
  const verdict = await composeScenarios["parent-lost"]?.(f.runner, () => "tok-" + ++n);
  return { verdict: verdict as Verdict, seen: f.seen, wallMs: performance.now() - t0 };
}

// The three runs go side by side so the file costs one scenario's wall time, not three.
let runs:
  | Promise<
      [
        Awaited<ReturnType<typeof run>>,
        Awaited<ReturnType<typeof run>>,
        Awaited<ReturnType<typeof run>>,
      ]
    >
  | undefined;
const all = () =>
  (runs ??= Promise.all([
    run({ parent: COLD_MS, child: COLD_MS }),
    run({ parent: "late", child: 0 }),
    run({ parent: 120_000, child: COLD_MS }),
  ]));

test("parent-lost passes when every invoke takes 1 s to start the verb", async () => {
  const [cold] = await all();
  assert.equal(cold.verdict.status, "pass", cold.verdict.message);
  assert.match(cold.verdict.message, /\d+ ms/);
});

test("parent-lost gives the parent a deadline for two cold starts and the child a longer one", async () => {
  const [cold] = await all();
  const parent = cold.seen.find((s) => s.role === "parent");
  const child = cold.seen.find((s) => s.role === "child");
  assert.ok(parent && child, "the parent or the child never ran: " + cold.verdict.message);
  assert.ok(parent.deadlineMs >= 2 * COLD_MS + 500, "parent deadline " + parent.deadlineMs);
  assert.ok(child.deadlineMs > parent.deadlineMs, "child deadline " + child.deadlineMs);
});

test("parent-lost ends the parent by its own deadline, with no abort signal, and the child after the root", async () => {
  const [cold] = await all();
  const parent = cold.seen.find((s) => s.role === "parent");
  assert.ok(parent, "no parent ran");
  assert.equal(parent.end, "timeout");
  assert.equal(parent.signal, false, "the parent was given a signal");
  const child = cold.seen.find((s) => s.role === "child");
  assert.ok(child && child.end !== "", "the child did not end");
  assert.equal(cold.seen.filter((s) => s.role === "other").length, 1, "the next call was not made");
});

test("parent-lost fails with the measured milliseconds when the child starts under 500 ms before the parent's deadline", async () => {
  const [, late] = await all();
  assert.equal(late.verdict.status, "fail", late.verdict.message);
  assert.match(late.verdict.message, /child/i);
  assert.match(late.verdict.message, /late|started/i);
  assert.match(late.verdict.message, /\d+ ms/, "no measured milliseconds: " + late.verdict.message);
});

test("parent-lost fails and says so when the parent never starts its child", async () => {
  const [, , never] = await all();
  assert.equal(never.verdict.status, "fail", never.verdict.message);
  assert.match(never.verdict.message, /never started/i);
  assert.match(
    never.verdict.message,
    /\d+ ms/,
    "no measured milliseconds: " + never.verdict.message,
  );
});

test("scenarios.ts imports no cloudflare: or node: module", () => {
  const src = readFileSync(SRC, "utf8");
  assert.equal(/from\s+["'](cloudflare|node):/.test(src), false);
});
