// ADR 0042 slice X6f: an app of createCore and the Hono adapter on the external executor, inside the pinned workerd and
// driven over HTTP, against an executor server whose containment proof alone is canned. At most 9 children at once. The
// rows that external-live.test.ts runs behind the sandbox too are in external-rows.ts.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  type CannedServer,
  socketParent,
  startCanned,
} from "../../runner/test/external-e2e-helpers.ts";
import { frontBinding, until, within } from "../../runner/test/external-server-helpers.ts";
import { fixture } from "../../runner/test/wasm-contract.ts";
import { withApp } from "./external-helpers.ts";
import {
  type Answer,
  depthEight,
  externalApp,
  is,
  jsLoop,
  jsWasmAndWrite,
  loops,
  neverAnswers,
  shares,
} from "./external-rows.ts";

const PARENT =
  process.platform === "linux" ? socketParent() : { skip: "the executor server needs linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;

// The executor server's gate: it holds every job sent to a child while the test says so.
function jobGate() {
  let wait = Promise.resolve();
  let open = (): void => {};
  return {
    promise: {
      // biome-ignore lint/suspicious/noThenProperty: the helper takes one promise, and this stands for the current one
      then: (a: () => void, b: () => void) => wait.then(a, b),
    } as unknown as Promise<void>,
    hold() {
      wait = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    open: () => open(),
  };
}

describe("X6f an app on the external executor in workerd", { skip: SKIP }, () => {
  const jobs = jobGate();
  const serverEvents: { kind: string }[] = [];
  const h = externalApp<CannedServer>(
    () =>
      startCanned({
        size: 8,
        maxProcesses: 9,
        gate: jobs.promise,
        onEvent: (e) => serverEvents.push(e),
      }),
    true,
  );
  before(() => h.before(), { timeout: 60_000 });
  after(async () => {
    jobs.open();
    await h.after();
  });

  test(
    "X6f.01 a JS function, a wasm function and a writing action answer, over MCP too",
    {
      timeout: 60_000,
    },
    () => jsWasmAndWrite(h),
  );

  test("X6f.02 (time) a JS loop answers 504 and its child is gone", {
    timeout: 60_000,
  }, async (t) => {
    t.diagnostic(`X6f.02 tries in ms: ${await jsLoop(h)}`);
  });

  test("X6f.03 (time) a wasm loop answers 504 and its child is gone", {
    timeout: 60_000,
  }, async (t) => {
    await h.deploy("alice", "wspin", fixture("probe"), { wall: 1_000 });
    t.diagnostic(`X6f.03 tries in ms: ${await loops(h, "alice:wspin", "\x01")}`);
  });

  test(
    "X6f.04 an import that never answers ends at the limit, and the gate sees the request end",
    {
      timeout: 60_000,
    },
    () => neverAnswers(h),
  );

  test(
    "X6f.05 a verb composed to depth 8 holds 8 connections and 8 children from one request",
    {
      timeout: 60_000,
    },
    () => depthEight(h),
  );

  test(
    "X6f.06 a caller's parked calls hold her share and leave another caller's call to run",
    {
      timeout: 60_000,
    },
    () => shares(h),
  );

  test("X6f.07 a cold compile shared by two requests outlives its leader's 504", {
    timeout: 60_000,
  }, async (t) => {
    await h.deploy("alice", "cold", fixture("probe"));
    // The build's wait is bounded by the request's deadline and not by wall_ms, so the leader's limit of 5 s is a
    // parent's: it composes the component.
    // The parent parks first, so that the server's gate is closed for the compile job and not for the parent's own.
    await h.deploy(
      "alice",
      "lead",
      "obj.getAt('/park/lead', 'x'); return compose('alice:cold', input)",
      {
        wall: 5_000,
        calls: "alice:cold",
      },
    );
    const compiles = () => h.server.jobs().filter((j) => j.op === "compile").length;
    const before = compiles();
    const order: string[] = [];
    let second: Promise<Answer> | undefined;
    is(await h.send("alice", "POST", "/__test/miss?on=1"), 204);
    try {
      const from = performance.now();
      const leader = h.call("alice", "alice:lead", "\0one").finally(() => order.push("leader"));
      await within("the parent to park", h.gate.waiting("lead"), 3_000);
      jobs.hold();
      h.gate.release("lead");
      await until("the compile job", () => compiles() === before + 1, 3_000);
      await new Promise((resolve) => setTimeout(resolve, 4_000 - (performance.now() - from)));
      assert.equal(order.join(), "", "the leader still waits when the second request arrives");
      second = h.call("alice", "alice:cold", "\0two").finally(() => order.push("second"));
      const led = await leader;
      is(led, 504);
      assert.equal(order.join(), "leader", "the second request still waits");
      order.push("open");
      jobs.open();
      const r = await second;
      t.diagnostic(
        `X6f.07 second answered ${Math.round(performance.now() - from)} ms after the leader began`,
      );
      is(r, 200, "two");
      assert.equal(order.join(), "leader,open,second");
      assert.equal(compiles(), before + 1, "one compile job for both");
    } finally {
      h.gate.release("lead");
      jobs.open();
      await h.send("alice", "POST", "/__test/miss?on=0");
      await second?.catch(() => {});
    }
  });

  test("X6f.08 an import runs as its own caller while another caller's call is parked", {
    timeout: 60_000,
  }, async () => {
    await h.put("alice", "alice", { secret: "alice-own" });
    await h.put("bob", "bob", { secret: "bob-only", $policy: { read: ["owner"] } });
    const park = "if (input) obj.getAt('/park/' + input, 'x');";
    await h.deploy(
      "alice",
      "peek",
      `${park} return JSON.stringify([obj.getAt('/alice', 'secret'), obj.getAt('/bob', 'secret') ?? null])`,
      { wall: 30_000 },
    );
    await h.deploy(
      "alice",
      "poke",
      `${park} obj.setAt('/bob', 'secret', 'taken'); return 'wrote'`,
      {
        wall: 30_000,
      },
    );
    for (const name of ["peek", "poke"]) {
      await h.deploy("alice", `via${name}`, `return compose('alice:${name}', input)`, {
        wall: 30_000,
        calls: `alice:${name}`,
      });
    }
    await h.deploy("bob", "own", `${park} return obj.getAt('/bob', 'secret')`, { wall: 30_000 });

    // Her own HTTP requests for his object.
    const read = await h.send("alice", "GET", "/act/bob");
    assert.ok(read.status === 403 || read.status === 404, `${read.status} ${read.body}`);
    const write = await h.send("alice", "PUT", "/act/bob", JSON.stringify({ secret: "taken" }));
    assert.ok(write.status === 403 || write.status === 404, `${write.status} ${write.body}`);

    // Each order of arrival: a server that kept the first caller's imports, or the latest, would answer her as him.
    let round = 0;
    for (const verb of ["peek", "viapeek", "poke", "viapoke"]) {
      for (const first of ["bob", "alice"] as const) {
        round++;
        const [a, b] = [`a-own${round}`, `b-own${round}`];
        const starts = {
          alice: () => h.call("alice", `alice:${verb}`, a),
          bob: () => h.call("bob", "bob:own", b),
        };
        const x = starts[first]();
        await within("the first call to park", h.gate.waiting(first === "bob" ? b : a), 10_000);
        const second = first === "bob" ? "alice" : "bob";
        const y = starts[second]();
        await within("the second call to park", h.gate.waiting(second === "bob" ? b : a), 10_000);
        const [hers, his] = first === "bob" ? [y, x] : [x, y];
        h.gate.release(a);
        const got = await hers;
        h.gate.release(b);
        is(await his, 200, "bob-only");
        const what = `${verb}, ${first} first: ${got.status} ${got.body}`;
        assert.ok(!got.body.includes("bob-only"), what);
        if (verb.endsWith("peek")) {
          // What her GET is refused, the verb's read does not get: her own value and nothing for his.
          assert.equal(got.status, 200, what);
          assert.equal(got.body, '["alice-own",null]', what);
        } else {
          assert.equal(got.status, write.status, what);
        }
      }
    }
    const after = await h.send("bob", "GET", "/act/bob");
    assert.equal(JSON.parse(after.body).secret, "bob-only", after.body);
  });

  test("X6f.09 an import's answer of 65,537 list items is 500 and no protocol breach", {
    timeout: 60_000,
  }, async () => {
    const props = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, 0]));
    await h.deploy(
      "alice",
      "count",
      "var s = obj.shapeAt('/alice/' + input);" +
        " return [s.properties.length, s.children.length, s.verbs.length].join(' ')",
      { wall: 20_000 },
    );
    // The answer's lists are counted together, and the object inherits the verbs of /alice.
    await h.put("alice", "alice/none", {});
    const empty = await h.call("alice", "alice:count", "none");
    is(empty, 200);
    const [own, children, verbs] = empty.body.split(" ").map(Number) as [number, number, number];
    assert.deepEqual([own, children], [0, 0], empty.body);
    assert.ok(verbs > 0, empty.body);
    await h.put("alice", "alice/fits", props(65_536 - verbs));
    await h.put("alice", "alice/over", props(65_537 - verbs));
    is(await h.call("alice", "alice:count", "fits"), 200, `${65_536 - verbs} 0 ${verbs}`);
    const over = await h.call("alice", "alice:count", "over");
    is(over, 500);
    assert.equal(JSON.parse(over.body).restact_code, "internal", over.body);
    // The same server serves the next call.
    is(await h.call("alice", "alice:count", "fits"), 200, `${65_536 - verbs} 0 ${verbs}`);

    const front = JSON.parse((await h.send("alice", "GET", "/__test/events")).body) as {
      kind: string;
    }[];
    assert.deepEqual(
      front.filter((e) => e.kind === "protocol-breach"),
      [],
    );
    const breaches = () => serverEvents.filter((e) => e.kind === "protocol-breach");
    assert.deepEqual(breaches(), []);
    // The server's recorder is wired: a frame of no known type is a breach, and it says so.
    const binding = frontBinding(h.server.socketPath);
    try {
      const res = (await binding.fetch("http://restact-executor/restact-executor", {
        headers: { Upgrade: "websocket" },
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      })) as { webSocket: { accept(): void; send(b: Uint8Array): void } };
      res.webSocket.accept();
      res.webSocket.send(new Uint8Array([5, 0, 0, 0, 0x7f, 0, 0, 0, 0]));
      await until("the server's breach event", () => breaches().length === 1, 5_000);
    } finally {
      binding.destroy();
    }

    // The front's recorder is wired: a Worker that did not opt in to an uncontained server is refused, and says so.
    const main = h.url;
    await withApp({ ...h.app(), uncontained: false }, async (u) => {
      h.url = u;
      try {
        is(await h.call("alice", "alice:count", "fits"), 503);
        const seen = JSON.parse((await h.send("alice", "GET", "/__test/events")).body);
        assert.deepEqual(
          seen.map((e: { kind: string; classification: string }) => [e.kind, e.classification]),
          [["start-failed", "external-uncontained"]],
        );
      } finally {
        h.url = main;
      }
    });
  });
});
