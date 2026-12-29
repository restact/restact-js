// ADR 0042 slice X6f: an app of createCore and the Hono adapter on the external executor, inside the pinned workerd and
// driven over HTTP, against an executor server whose containment proof alone is canned. At most 9 children at once.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { tenantOf } from "../../core/src/callTree.ts";
import { tenantNamer } from "../../runner/src/workerd/slots.ts";
import {
  type CannedServer,
  socketParent,
  startCanned,
} from "../../runner/test/external-e2e-helpers.ts";
import { frontBinding, until, within } from "../../runner/test/external-server-helpers.ts";
import { fixture } from "../../runner/test/wasm-contract.ts";
import { defer, type Gate, startGate, withApp } from "./external-helpers.ts";

const PARENT =
  process.platform === "linux" ? socketParent() : { skip: "the executor server needs linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;

type User = "alice" | "bob";
type Answer = { status: number; body: string; headers: Headers };

const alive = (pid: number): boolean => {
  try {
    readFileSync(`/proc/${pid}/stat`);
    return true;
  } catch {
    return false;
  }
};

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
  let canned: CannedServer;
  let gate: Gate;
  let dir: string;
  let url: string;
  let stop = (): void => {};
  let session: Promise<void> | undefined;

  const app = () => ({ socketPath: canned.socketPath, gatePath: gate.path });

  async function send(
    user: User,
    method: string,
    path: string,
    body?: string | Uint8Array,
    type = "application/json",
  ): Promise<Answer> {
    const res = await fetch(url + path, {
      method,
      headers: { "x-test-user": user, ...(body === undefined ? {} : { "content-type": type }) },
      ...(body === undefined ? {} : { body: body as BodyInit }),
      signal: AbortSignal.timeout(40_000),
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }
  const call = (user: User, route: string, input = "") =>
    send(user, "POST", `/act/${route}`, input, "application/octet-stream");

  const get = (user: User, route: string, input: string) =>
    send(user, "GET", `/act/${route}?input=${encodeURIComponent(input)}`);

  // A PUT of the whole object; its owner is the caller who created it.
  async function put(user: User, path: string, value: unknown): Promise<void> {
    const r = await send(user, "PUT", `/act/${path}`, JSON.stringify(value));
    assert.ok(r.status < 300, `PUT /act/${path}: ${r.status} ${r.body}`);
  }
  // Each verb hangs on its owner's object, /alice or /bob, which before() creates.
  async function deploy(
    user: User,
    name: string,
    code: string | Uint8Array,
    o: { kind?: "action" | "function"; wall?: number; calls?: string } = {},
  ): Promise<void> {
    const wasm = typeof code !== "string";
    const query = [
      `verb=${encodeURIComponent(`${user}:${name}`)}`,
      `kind=${o.kind ?? "action"}`,
      `produces=${encodeURIComponent("text/plain")}`,
      ...(o.wall === undefined ? [] : [`wall_ms=${o.wall}`]),
      ...(o.calls === undefined ? [] : [`calls=${encodeURIComponent(o.calls)}`]),
    ].join("&");
    const r = await send(
      user,
      "POST",
      `/act/modules?${query}`,
      wasm ? code : `function invoke(input) { ${code} }`,
      wasm ? "application/wasm" : "text/javascript",
    );
    assert.equal(r.status, 201, `deploying ${user}:${name}: ${r.body}`);
  }
  const is = (r: Answer, status: number, body?: string) => {
    assert.equal(r.status, status, r.body);
    if (body !== undefined) assert.equal(r.body, body);
  };
  const noConnection = () =>
    until("the server's connections to end", () => canned.server.connections.open === 0, 10_000);

  before(
    async () => {
      const parent = socketParent() as { dir: string };
      dir = mkdtempSync(join(parent.dir, "restact-x6-gate-"));
      chmodSync(dir, 0o700);
      canned = await startCanned({
        size: 8,
        maxProcesses: 9,
        gate: jobs.promise,
        onEvent: (e) => serverEvents.push(e),
      });
      gate = await startGate(dir);
      const up = defer();
      const done = defer();
      stop = done.resolve;
      session = withApp({ ...app(), uncontained: true }, async (u) => {
        url = u;
        up.resolve();
        await done.promise;
      });
      await Promise.race([up.promise, session]);
      await put("alice", "alice", {});
      await put("bob", "bob", {});
    },
    { timeout: 60_000 },
  );
  after(async () => {
    jobs.open();
    stop();
    try {
      await session;
    } finally {
      await canned?.end();
      await gate?.end();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("X6f.01 a JS function, a wasm function and a writing action answer, over MCP too", {
    timeout: 60_000,
  }, async () => {
    await deploy("alice", "hello", "return 'hello ' + input", { kind: "function" });
    await deploy("alice", "echo", fixture("probe"), { kind: "function" });
    await deploy("alice", "write", "obj.set('written', input); return 'stored'");

    is(await get("alice", "alice:hello", "world"), 200, "hello world");
    // The probe returns what follows its first byte, 0.
    is(await get("alice", "alice:echo", "\0from wasm"), 200, "from wasm");
    is(await call("alice", "alice:write", "kept"), 200, "stored");
    const stored = await send("alice", "GET", "/act/alice");
    is(stored, 200);
    assert.equal(JSON.parse(stored.body).written, "kept", stored.body);

    const mcp = await send(
      "alice",
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "call_function", arguments: { route: "alice:hello", input: { a: 1 } } },
      }),
    );
    is(mcp, 200);
    const out = JSON.parse(mcp.body);
    assert.equal(out.error, undefined, mcp.body);
    assert.notEqual(out.result.isError, true, mcp.body);
    assert.equal(out.result.content[0].text, 'hello {"a":1}', mcp.body);

    const service = await send("alice", "GET", "/.well-known/restact");
    is(service, 200);
    assert.ok(service.body.includes('"mcp-facet"'), service.body);
  });

  // Three tries of a looping verb with a limit of 1 s: each answers 504 and loses its child; the best is within 1 s of
  // the limit.
  async function loops(route: string, input: string): Promise<number[]> {
    const took: number[] = [];
    for (let i = 0; i < 3; i++) {
      const before = canned.jobs().length;
      const at = performance.now();
      const r = await call("alice", route, input);
      took.push(Math.round(performance.now() - at));
      is(r, 504);
      assert.equal(JSON.parse(r.body).restact_code, "timeout", r.body);
      const ran = canned.jobs().slice(before);
      assert.equal(ran.length, 1, "the try ran in one child");
      const pid = ran[0]?.pid as number;
      await until(`child ${pid} to be gone`, () => !alive(pid), 10_000);
    }
    assert.ok(Math.max(...took) <= 10_000, `a try passed 10 s: ${took}`);
    assert.ok(Math.min(...took) <= 2_000, `no try within 1 s of the limit: ${took}`);
    return took;
  }

  test("X6f.02 (time) a JS loop answers 504 and its child is gone", {
    timeout: 60_000,
  }, async (t) => {
    await deploy("alice", "spin", "while (true) {}", { wall: 1_000 });
    t.diagnostic(`X6f.02 tries in ms: ${await loops("alice:spin", "")}`);
  });

  test("X6f.03 (time) a wasm loop answers 504 and its child is gone", {
    timeout: 60_000,
  }, async (t) => {
    await deploy("alice", "wspin", fixture("probe"), { wall: 1_000 });
    t.diagnostic(`X6f.03 tries in ms: ${await loops("alice:wspin", "\x01")}`);
  });

  test("X6f.04 an import that never answers ends at the limit, and the gate sees the request end", {
    timeout: 60_000,
  }, async () => {
    await deploy("alice", "never", "obj.getAt('/park/never', 'x'); return 'no'", { wall: 1_000 });
    const before = canned.jobs().length;
    const answer = call("alice", "alice:never");
    await within("the import to reach the gate", gate.waiting("never"), 10_000);
    const r = await answer;
    is(r, 504);
    const pid = canned.jobs()[before]?.pid as number;
    await until(`child ${pid} to be gone`, () => !alive(pid), 10_000);
    await within("the gate to see the request end", gate.ended("never"), 10_000);
  });

  test("X6f.05 a verb composed to depth 8 holds 8 connections and 8 children from one request", {
    timeout: 60_000,
  }, async () => {
    // A verb that composes itself is a composition cycle, so the depth is a chain of 8 verbs.
    for (let n = 8; n >= 1; n--) {
      const next = `alice:d${n + 1}`;
      await deploy(
        "alice",
        `d${n}`,
        n === 8
          ? "obj.getAt('/park/leaf', 'x'); return '8'"
          : `return '${n},' + compose('${next}', '')`,
        { wall: 30_000, ...(n === 8 ? {} : { calls: next }) },
      );
    }
    await noConnection();
    const before = canned.jobs().length;
    const answer = call("alice", "alice:d1");
    try {
      await within(
        "the leaf to be parked",
        Promise.race([
          gate.waiting("leaf"),
          answer.then((r) => assert.fail(`answered before its leaf: ${r.status} ${r.body}`)),
        ]),
        30_000,
      );
      assert.equal(canned.server.connections.open, 8, "open connections");
      const pids = canned
        .jobs()
        .slice(before)
        .map((j) => j.pid);
      assert.equal(new Set(pids).size, 8, `one child per level: ${pids}`);
      assert.ok(pids.every(alive), "all 8 children are alive");
    } finally {
      gate.release("leaf");
    }
    is(await answer, 200, "1,2,3,4,5,6,7,8");
    await noConnection();
  });

  test("X6f.06 a caller's parked calls hold her share and leave another caller's call to run", {
    timeout: 60_000,
  }, async () => {
    await deploy("alice", "park", "obj.getAt('/park/' + input, 'x'); return input", {
      wall: 30_000,
    });
    await deploy("bob", "hello", "return 'hello ' + input");
    await noConnection();
    const before = canned.jobs().length;
    // 7 is the server's share of 8 places.
    const keys = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    let answered = 0;
    const held = keys.map((k) => call("alice", "alice:park", k).finally(() => answered++));
    let further: Promise<Answer> | undefined;
    let early: Answer | undefined;
    try {
      await within("7 parked calls", Promise.all(keys.map((k) => gate.waiting(k))), 30_000);
      further = call("alice", "alice:park", "a8").then((r) => {
        early = r;
        return r;
      });
      await until(
        "her further call to wait or be refused",
        () => canned.waiting() === 1 || !!early,
        10_000,
      );
      is(await call("bob", "bob:hello", "there"), 200, "hello there");
      assert.equal(answered, 0, "her calls are still parked");
    } finally {
      for (const k of [...keys, "a8"]) gate.release(k);
    }
    for (const [i, r] of (await Promise.all(held)).entries()) is(r, 200, keys[i]);
    const r = await (further as Promise<Answer>);
    if (r.status === 503) assert.ok(r.headers.get("retry-after"), "503 names when to retry");
    else is(r, 200, "a8");

    const tenants = canned
      .jobs()
      .slice(before)
      .map((j) => j.tenant as string);
    assert.equal(tenants.length, r.status === 503 ? 8 : 9, "one job per call that ran");
    // Bob's job is the eighth: his call came after her 7 were in their imports, while her further one waited.
    const [bobs] = tenants.splice(7, 1);
    assert.equal(new Set(tenants).size, 1, `her jobs carry one tenant: ${tenants}`);
    assert.notEqual(bobs, tenants[0]);
    // The server gets the keyed name of the core's tenant, so neither that tenant nor another spelling of the caller.
    const keyedName = tenantNamer(new TextEncoder().encode("k".repeat(32)));
    for (const [name, user] of [
      [bobs, "bob"],
      [tenants[0], "alice"],
    ] as const) {
      assert.ok(typeof name === "string" && name.length >= 16, `a tenant: ${name}`);
      assert.doesNotMatch(name, /alice|bob/i);
      const own = (await tenantOf(true, user)) as string;
      assert.notEqual(name, own, "the core's own tenant reached the server");
      assert.equal(name, await keyedName(own), `${user}'s tenant is the keyed name`);
    }
  });

  test("X6f.07 a cold compile shared by two requests outlives its leader's 504", {
    timeout: 60_000,
  }, async (t) => {
    await deploy("alice", "cold", fixture("probe"));
    // The build's wait is bounded by the request's deadline and not by wall_ms, so the leader's limit of 5 s is a
    // parent's: it composes the component.
    // The parent parks first, so that the server's gate is closed for the compile job and not for the parent's own.
    await deploy(
      "alice",
      "lead",
      "obj.getAt('/park/lead', 'x'); return compose('alice:cold', input)",
      {
        wall: 5_000,
        calls: "alice:cold",
      },
    );
    const compiles = () => canned.jobs().filter((j) => j.op === "compile").length;
    const before = compiles();
    const order: string[] = [];
    let second: Promise<Answer> | undefined;
    is(await send("alice", "POST", "/__test/miss?on=1"), 204);
    try {
      const from = performance.now();
      const leader = call("alice", "alice:lead", "\0one").finally(() => order.push("leader"));
      await within("the parent to park", gate.waiting("lead"), 3_000);
      jobs.hold();
      gate.release("lead");
      await until("the compile job", () => compiles() === before + 1, 3_000);
      await new Promise((resolve) => setTimeout(resolve, 4_000 - (performance.now() - from)));
      assert.equal(order.join(), "", "the leader still waits when the second request arrives");
      second = call("alice", "alice:cold", "\0two").finally(() => order.push("second"));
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
      gate.release("lead");
      jobs.open();
      await send("alice", "POST", "/__test/miss?on=0");
      await second?.catch(() => {});
    }
  });

  test("X6f.08 an import runs as its own caller while another caller's call is parked", {
    timeout: 60_000,
  }, async () => {
    await put("alice", "alice", { secret: "alice-own" });
    await put("bob", "bob", { secret: "bob-only", $policy: { read: ["owner"] } });
    const park = "if (input) obj.getAt('/park/' + input, 'x');";
    await deploy(
      "alice",
      "peek",
      `${park} return JSON.stringify([obj.getAt('/alice', 'secret'), obj.getAt('/bob', 'secret') ?? null])`,
      { wall: 30_000 },
    );
    await deploy("alice", "poke", `${park} obj.setAt('/bob', 'secret', 'taken'); return 'wrote'`, {
      wall: 30_000,
    });
    for (const name of ["peek", "poke"]) {
      await deploy("alice", `via${name}`, `return compose('alice:${name}', input)`, {
        wall: 30_000,
        calls: `alice:${name}`,
      });
    }
    await deploy("bob", "own", `${park} return obj.getAt('/bob', 'secret')`, { wall: 30_000 });

    // Her own HTTP requests for his object.
    const read = await send("alice", "GET", "/act/bob");
    assert.ok(read.status === 403 || read.status === 404, `${read.status} ${read.body}`);
    const write = await send("alice", "PUT", "/act/bob", JSON.stringify({ secret: "taken" }));
    assert.ok(write.status === 403 || write.status === 404, `${write.status} ${write.body}`);

    // Each order of arrival: a server that kept the first caller's imports, or the latest, would answer her as him.
    let round = 0;
    for (const verb of ["peek", "viapeek", "poke", "viapoke"]) {
      for (const first of ["bob", "alice"] as const) {
        round++;
        const [a, b] = [`a-own${round}`, `b-own${round}`];
        const starts = {
          alice: () => call("alice", `alice:${verb}`, a),
          bob: () => call("bob", "bob:own", b),
        };
        const x = starts[first]();
        await within("the first call to park", gate.waiting(first === "bob" ? b : a), 10_000);
        const second = first === "bob" ? "alice" : "bob";
        const y = starts[second]();
        await within("the second call to park", gate.waiting(second === "bob" ? b : a), 10_000);
        const [hers, his] = first === "bob" ? [y, x] : [x, y];
        gate.release(a);
        const got = await hers;
        gate.release(b);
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
    const after = await send("bob", "GET", "/act/bob");
    assert.equal(JSON.parse(after.body).secret, "bob-only", after.body);
  });

  test("X6f.09 an import's answer of 65,537 list items is 500 and no protocol breach", {
    timeout: 60_000,
  }, async () => {
    const props = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, 0]));
    await deploy(
      "alice",
      "count",
      "var s = obj.shapeAt('/alice/' + input);" +
        " return [s.properties.length, s.children.length, s.verbs.length].join(' ')",
      { wall: 20_000 },
    );
    // The answer's lists are counted together, and the object inherits the verbs of /alice.
    await put("alice", "alice/none", {});
    const empty = await call("alice", "alice:count", "none");
    is(empty, 200);
    const [own, children, verbs] = empty.body.split(" ").map(Number) as [number, number, number];
    assert.deepEqual([own, children], [0, 0], empty.body);
    assert.ok(verbs > 0, empty.body);
    await put("alice", "alice/fits", props(65_536 - verbs));
    await put("alice", "alice/over", props(65_537 - verbs));
    is(await call("alice", "alice:count", "fits"), 200, `${65_536 - verbs} 0 ${verbs}`);
    const over = await call("alice", "alice:count", "over");
    is(over, 500);
    assert.equal(JSON.parse(over.body).restact_code, "internal", over.body);
    // The same server serves the next call.
    is(await call("alice", "alice:count", "fits"), 200, `${65_536 - verbs} 0 ${verbs}`);

    const front = JSON.parse((await send("alice", "GET", "/__test/events")).body) as {
      kind: string;
    }[];
    assert.deepEqual(
      front.filter((e) => e.kind === "protocol-breach"),
      [],
    );
    const breaches = () => serverEvents.filter((e) => e.kind === "protocol-breach");
    assert.deepEqual(breaches(), []);
    // The server's recorder is wired: a frame of no known type is a breach, and it says so.
    const binding = frontBinding(canned.socketPath);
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
    const main = url;
    await withApp({ ...app(), uncontained: false }, async (u) => {
      url = u;
      try {
        is(await call("alice", "alice:count", "fits"), 503);
        const seen = JSON.parse((await send("alice", "GET", "/__test/events")).body);
        assert.deepEqual(
          seen.map((e: { kind: string; classification: string }) => [e.kind, e.classification]),
          [["start-failed", "external-uncontained"]],
        );
      } finally {
        url = main;
      }
    });
  });
});
