// The app of external-helpers.ts over HTTP, and the X6f rows that run both against the canned server and behind the
// sandbox (ADR 0042 X6i.02): each row is one body, so the two cannot drift apart.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tenantOf } from "../../core/src/callTree.ts";
import { tenantNamer } from "../../runner/src/workerd/slots.ts";
import { type CannedServer, socketParent } from "../../runner/test/external-e2e-helpers.ts";
import { until, within } from "../../runner/test/external-server-helpers.ts";
import { fixture } from "../../runner/test/wasm-contract.ts";
import { defer, type Gate, startGate, withApp } from "./external-helpers.ts";

export type User = "alice" | "bob";
export type Answer = { status: number; body: string; headers: Headers };

export const alive = (pid: number): boolean => {
  try {
    readFileSync(`/proc/${pid}/stat`);
    return true;
  } catch {
    return false;
  }
};

export const is = (r: Answer, status: number, body?: string) => {
  assert.equal(r.status, status, r.body);
  if (body !== undefined) assert.equal(r.body, body);
};

// workerd with the app in front of the server that start() makes, and the gate, from before() to after().
export function externalApp<S extends { socketPath: string; end(): Promise<void> }>(
  start: () => Promise<S>,
  uncontained: boolean,
) {
  let server: S | undefined;
  let gate: Gate | undefined;
  let dir: string | undefined;
  let stop = (): void => {};
  let session: Promise<void> | undefined;

  async function send(
    user: User,
    method: string,
    path: string,
    body?: string | Uint8Array,
    type = "application/json",
  ): Promise<Answer> {
    const res = await fetch(h.url + path, {
      method,
      headers: { "x-test-user": user, ...(body === undefined ? {} : { "content-type": type }) },
      ...(body === undefined ? {} : { body: body as BodyInit }),
      signal: AbortSignal.timeout(40_000),
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }
  // A PUT of the whole object; its owner is the caller who created it.
  async function put(user: User, path: string, value: unknown): Promise<void> {
    const r = await send(user, "PUT", `/act/${path}`, JSON.stringify(value));
    assert.ok(r.status < 300, `PUT /act/${path}: ${r.status} ${r.body}`);
  }

  const h = {
    // A row may point it at a second front for a while.
    url: "",
    get server(): S {
      return server as S;
    },
    // Undefined only where before() failed, which a finally has to stand.
    get gate(): Gate {
      return gate as Gate;
    },
    app: () => ({ socketPath: (server as S).socketPath, gatePath: (gate as Gate).path }),
    send,
    put,
    call: (user: User, route: string, input = "") =>
      send(user, "POST", `/act/${route}`, input, "application/octet-stream"),
    get: (user: User, route: string, input: string) =>
      send(user, "GET", `/act/${route}?input=${encodeURIComponent(input)}`),
    // Each verb hangs on its owner's object, /alice or /bob, which before() creates.
    async deploy(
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
    },
    async before(): Promise<void> {
      const parent = socketParent() as { dir: string };
      dir = mkdtempSync(join(parent.dir, "restact-x6-gate-"));
      chmodSync(dir, 0o700);
      server = await start();
      gate = await startGate(dir);
      const up = defer();
      const done = defer();
      stop = done.resolve;
      session = withApp({ ...h.app(), uncontained }, async (u) => {
        h.url = u;
        up.resolve();
        await done.promise;
      });
      await Promise.race([up.promise, session]);
      await put("alice", "alice", {});
      await put("bob", "bob", {});
    },
    async after(): Promise<void> {
      stop();
      try {
        await session;
      } finally {
        await server?.end();
        await gate?.end();
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    },
  };
  return h;
}

// The rows read the server's record of its children and jobs.
export type App = ReturnType<typeof externalApp<CannedServer>>;

const noConnection = (h: App) =>
  until("the server's connections to end", () => h.server.server.connections.open === 0, 10_000);

// Three tries of a looping verb with a limit of 1 s: each answers 504 and loses its child; the best is within 1 s of the
// limit.
export async function loops(h: App, route: string, input: string): Promise<number[]> {
  const took: number[] = [];
  for (let i = 0; i < 3; i++) {
    const before = h.server.jobs().length;
    const at = performance.now();
    const r = await h.call("alice", route, input);
    took.push(Math.round(performance.now() - at));
    is(r, 504);
    assert.equal(JSON.parse(r.body).restact_code, "timeout", r.body);
    const ran = h.server.jobs().slice(before);
    assert.equal(ran.length, 1, "the try ran in one child");
    const pid = ran[0]?.pid as number;
    await until(`child ${pid} to be gone`, () => !alive(pid), 10_000);
  }
  assert.ok(Math.max(...took) <= 10_000, `a try passed 10 s: ${took}`);
  assert.ok(Math.min(...took) <= 2_000, `no try within 1 s of the limit: ${took}`);
  return took;
}

// X6f.01
export async function jsWasmAndWrite(h: App): Promise<void> {
  await h.deploy("alice", "hello", "return 'hello ' + input", { kind: "function" });
  await h.deploy("alice", "echo", fixture("probe"), { kind: "function" });
  await h.deploy("alice", "write", "obj.set('written', input); return 'stored'");

  is(await h.get("alice", "alice:hello", "world"), 200, "hello world");
  // The probe returns what follows its first byte, 0.
  is(await h.get("alice", "alice:echo", "\0from wasm"), 200, "from wasm");
  is(await h.call("alice", "alice:write", "kept"), 200, "stored");
  const stored = await h.send("alice", "GET", "/act/alice");
  is(stored, 200);
  assert.equal(JSON.parse(stored.body).written, "kept", stored.body);

  const mcp = await h.send(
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

  const service = await h.send("alice", "GET", "/.well-known/restact");
  is(service, 200);
  assert.ok(service.body.includes('"mcp-facet"'), service.body);
}

// X6f.02
export async function jsLoop(h: App): Promise<number[]> {
  await h.deploy("alice", "spin", "while (true) {}", { wall: 1_000 });
  return loops(h, "alice:spin", "");
}

// X6f.04
export async function neverAnswers(h: App): Promise<void> {
  await h.deploy("alice", "never", "obj.getAt('/park/never', 'x'); return 'no'", { wall: 1_000 });
  const before = h.server.jobs().length;
  const answer = h.call("alice", "alice:never");
  await within("the import to reach the gate", h.gate.waiting("never"), 10_000);
  const r = await answer;
  is(r, 504);
  const pid = h.server.jobs()[before]?.pid as number;
  await until(`child ${pid} to be gone`, () => !alive(pid), 10_000);
  await within("the gate to see the request end", h.gate.ended("never"), 10_000);
}

// X6f.05
export async function depthEight(h: App): Promise<void> {
  // A verb that composes itself is a composition cycle, so the depth is a chain of 8 verbs.
  for (let n = 8; n >= 1; n--) {
    const next = `alice:d${n + 1}`;
    await h.deploy(
      "alice",
      `d${n}`,
      n === 8
        ? "obj.getAt('/park/leaf', 'x'); return '8'"
        : `return '${n},' + compose('${next}', '')`,
      { wall: 30_000, ...(n === 8 ? {} : { calls: next }) },
    );
  }
  await noConnection(h);
  const before = h.server.jobs().length;
  const answer = h.call("alice", "alice:d1");
  try {
    await within(
      "the leaf to be parked",
      Promise.race([
        h.gate.waiting("leaf"),
        answer.then((r) => assert.fail(`answered before its leaf: ${r.status} ${r.body}`)),
      ]),
      30_000,
    );
    assert.equal(h.server.server.connections.open, 8, "open connections");
    const pids = h.server
      .jobs()
      .slice(before)
      .map((j) => j.pid);
    assert.equal(new Set(pids).size, 8, `one child per level: ${pids}`);
    assert.ok(pids.every(alive), "all 8 children are alive");
  } finally {
    h.gate.release("leaf");
  }
  is(await answer, 200, "1,2,3,4,5,6,7,8");
  await noConnection(h);
}

// X6f.06
export async function shares(h: App): Promise<void> {
  await h.deploy("alice", "park", "obj.getAt('/park/' + input, 'x'); return input", {
    wall: 30_000,
  });
  await h.deploy("bob", "hello", "return 'hello ' + input");
  await noConnection(h);
  const before = h.server.jobs().length;
  // 7 is the server's share of 8 places.
  const keys = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
  let answered = 0;
  const held = keys.map((k) => h.call("alice", "alice:park", k).finally(() => answered++));
  let further: Promise<Answer> | undefined;
  let early: Answer | undefined;
  try {
    await within("7 parked calls", Promise.all(keys.map((k) => h.gate.waiting(k))), 30_000);
    further = h.call("alice", "alice:park", "a8").then((r) => {
      early = r;
      return r;
    });
    await until(
      "her further call to wait or be refused",
      () => h.server.waiting() === 1 || !!early,
      10_000,
    );
    is(await h.call("bob", "bob:hello", "there"), 200, "hello there");
    assert.equal(answered, 0, "her calls are still parked");
  } finally {
    for (const k of [...keys, "a8"]) h.gate.release(k);
  }
  for (const [i, r] of (await Promise.all(held)).entries()) is(r, 200, keys[i]);
  const r = await (further as Promise<Answer>);
  if (r.status === 503) assert.ok(r.headers.get("retry-after"), "503 names when to retry");
  else is(r, 200, "a8");

  const tenants = h.server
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
}
