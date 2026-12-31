// ADR 0011, "Black box, hono, after T0": HTTP verbs deployed and called over HTTP through restact(core) on a Hono app,
// on the real js_runner.wasm, in process (createRunner) and on the Node pool (createPool).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import type { Core, Principal, PrincipalProvider } from "@restact/core";
import { Hono } from "hono";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { restact } from "../src/index.ts";
import { anchored, BASE, listen, problemCode, raw } from "./harness.ts";

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };

type Closable = { close(): Promise<void> };
type Sink = (e: { line: string }) => void;
const drivers = [
  {
    name: "createRunner",
    make: (onLog?: Sink) => makeRunner({ onLog }) as Promise<unknown> as Promise<Closable>,
  },
  {
    name: "createPool",
    make: (onLog?: Sink) => makePool({ onLog }) as Promise<unknown> as Promise<Closable>,
  },
] as const;

// Every field of the answer that a verb or the core decides, so two drivers are compared on all of it.
const SKIP = new Set(["date", "connection", "keep-alive", "transfer-encoding", "content-length"]);
const seen = async (res: Response) => ({
  status: res.status,
  fields: [...res.headers].filter(([k]) => !SKIP.has(k)).sort(),
  body: await res.text(),
});

// source, deploy query: each verb the group exercises, by route.
const VERBS: Record<string, { kind: "action" | "function"; query: string; src: string }> = {
  made: {
    kind: "action",
    query: "http=true&produces=text/plain",
    src: `function handle(i) { return { status: 201, headers: { Location: "/pets/1",
      "Content-Disposition": 'attachment; filename="pet.txt"' }, body: "made" }; }`,
  },
  moved: {
    kind: "function",
    query: "http=true&redirects=same-origin",
    src: `function handle(i) { return { status: 302, headers: { Location: "/pets/1" } }; }`,
  },
  evil: {
    kind: "function",
    query: "http=true&redirects=same-origin",
    src: `function handle(i) { return { status: 302, headers: { Location: "//evil.example/" } }; }`,
  },
  relative: {
    kind: "action",
    query: "http=true&produces=text/plain",
    src: `function handle(i) { return { status: 201, headers: { Location: "orders/17" } }; }`,
  },
  event: {
    kind: "function",
    query: "http=true&produces=text/plain&request_headers=x-github-event",
    src: `function handle(i) { return { body: String(request.header("x-github-event")) }; }`,
  },
  missing: {
    kind: "function",
    query: "http=true&produces=text/plain",
    src: `function handle(i) { return { status: 404, body: "no such pet" }; }`,
  },
  auth: {
    kind: "function",
    query: "http=true&produces=text/plain",
    src: `function handle(i) { return { body: String(request.header("authorization")) }; }`,
  },
  // Plain verbs (no http): each calls one import inside a try whose catch would answer 200 if it ran.
  ...Object.fromEntries(
    [
      ["method", "request.method()"],
      ["header", "request.header('x')"],
      ["status", "response.setStatus(201)"],
      ["field", "response.setHeader('Content-Language', 'en')"],
      ["type", "response.setContentType('text/plain')"],
    ].map(([n, c]) => [
      `plain${n}`,
      {
        kind: "action" as const,
        query: "produces=text/plain",
        src: `function invoke(i) { try { ${c} } catch (e) { log('caught'); return 'caught' } return 'ran'; }`,
      },
    ]),
  ),
  malformed: {
    kind: "function",
    query: "http=true",
    src: `function handle(i) { return { statusCode: 201 }; }`,
  },
};

for (const d of drivers) {
  describe(`HTTP verbs over Hono on the real runner, ${d.name}`, () => {
    let runner: Closable;
    let server: Awaited<ReturnType<typeof listen>>;
    let served = 0;
    const lines: string[] = [];

    before(async () => {
      runner = await d.make((e) => lines.push(e.line));
      const m = memoryStore();
      const principal: PrincipalProvider = {
        configured: true,
        identityFields: ["authorization"],
        challenge: 'Bearer realm="restact"',
        authenticate: () => Promise.resolve({ principal: ALICE }),
      };
      const real = createCore({
        basePath: BASE,
        // Differs from the routing base, so a reference shows which of the two it was written with.
        publicBasePath: "/pub",
        runner: runner as never,
        // The in-process runner cannot preempt (ADR 0019); the pool can and needs no opt-in.
        ...(d.name === "createRunner" ? { trustedVerbs: true } : {}),
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal,
        httpVerbs: {},
      });
      // Counts what reached the core, so a rename of the seam fails the tests that assert it.
      const core: Core = {
        ...real,
        fetch(request, host, target) {
          served++;
          return real.fetch(request, host, target);
        },
      };
      const app = new Hono();
      app.all(`${BASE}/*`, restact(core));
      server = await listen(app);
      for (const [name, v] of Object.entries(VERBS)) {
        await anchored(server.origin, `a:${name}`);
        const res = await fetch(
          `${server.origin}${BASE}/act/modules?verb=${encodeURIComponent(`a:${name}`)}&kind=${v.kind}&${v.query}`,
          { method: "POST", headers: { "content-type": "text/javascript" }, body: v.src },
        );
        assert.equal(res.status, 201, `deploying ${name}: ${await res.text()}`);
      }
    });
    after(async () => {
      await server.close();
      await runner.close();
    });

    const url = (name: string) => `${server.origin}${BASE}/act/a:${name}`;
    const call = (name: string, method = "GET", init: RequestInit = {}) =>
      fetch(url(name), {
        method,
        redirect: "manual",
        body: method === "POST" ? "x" : null,
        ...init,
      });

    it("an action answers 201 with Location, Content-Disposition and its body", async () => {
      const before = served;
      const res = await call("made", "POST");
      assert.equal(res.status, 201);
      assert.equal(res.headers.get("location"), "/pets/1");
      assert.equal(res.headers.get("content-disposition"), 'attachment; filename="pet.txt"');
      assert.equal(res.headers.get("content-type"), "text/plain");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(await res.text(), "made");
      assert.equal(served, before + 1, "the request reached core.fetch");
    });

    it("a relative Location is sent resolved against the request, with the public base", async () => {
      const before = served;
      const res = await call("relative", "POST");
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(res.headers.get("location"), "/pub/act/orders/17");
      assert.equal(served, before + 1, "the request reached core.fetch");
    });

    it("a function answers 302 under same-origin", async () => {
      const res = await call("moved");
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "/pets/1");
    });

    // The verb is attacker-supplied code: a redirect off the server's origin must never leave as a Location.
    it("a function redirecting to //evil.example/ is 500 invalid-verb-response, with no Location", async () => {
      const res = await call("evil");
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("location"), null);
      const text = await res.text();
      assert.equal(problemCode(text), "invalid-verb-response");
      assert.ok(!text.includes("evil.example"), "the refusal never repeats the value");
    });

    // H§http-request "Values": Fetch combines the field lines before the core sees them, so the verb reads both.
    it("X-GitHub-Event on two field lines over a raw socket: the verb reads `push, ping`", async () => {
      const r = await raw(server.port, [
        `GET ${BASE}/act/a:event HTTP/1.1`,
        `Host: 127.0.0.1:${server.port}`,
        "X-GitHub-Event: push",
        "X-GitHub-Event: ping",
        "Connection: close",
      ]);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.body, "push, ping");
    });

    it("X-GitHub-Event on one field line is echoed by the verb", async () => {
      const r = await raw(server.port, [
        `GET ${BASE}/act/a:event HTTP/1.1`,
        `Host: 127.0.0.1:${server.port}`,
        "X-GitHub-Event: push",
        "Connection: close",
      ]);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.body, "push");
    });

    it("a function answering 404 text/plain is served as content, private, no-cache, with no ETag", async () => {
      const res = await call("missing");
      assert.equal(res.status, 404);
      assert.equal(res.headers.get("content-type"), "text/plain");
      assert.equal(res.headers.get("cache-control"), "private, no-cache");
      assert.equal(res.headers.get("etag"), null);
      assert.equal(await res.text(), "no such pet");
    });

    it("Authorization cannot be declared: the deploy is 400 naming request_headers", async () => {
      await anchored(server.origin, "a:nope");
      const res = await fetch(
        `${server.origin}${BASE}/act/modules?verb=a:nope&kind=function&http=true&request_headers=authorization`,
        { method: "POST", headers: { "content-type": "text/javascript" }, body: VERBS.auth?.src },
      );
      assert.equal(res.status, 400);
      const raw = await res.text();
      assert.equal(problemCode(raw), "invalid-input");
      const b = JSON.parse(raw) as { errors?: { source?: { parameter?: string } }[] };
      assert.ok(
        b.errors?.some((e) => e.source?.parameter === "request_headers"),
        JSON.stringify(b),
      );
    });

    // N12: header("authorization") is an undeclared name, so it throws; uncaught it is the answer, and the caller's
    // credential is not echoed back.
    it("a verb asking header('authorization') is 422 invalid-input and never sees the credential", async () => {
      const res = await call("auth", "GET", { headers: { authorization: "Bearer secret-token" } });
      assert.equal(res.status, 422);
      const text = await res.text();
      assert.equal(problemCode(text), "invalid-input");
      assert.ok(text.includes("request_headers"), text);
      assert.ok(!text.includes("secret-token"));
    });

    // H§http-guest: a verb deployed without http holds neither request nor response; any call is a trap, and the
    // verb's catch does not run (it would answer 200 'caught').
    for (const n of ["method", "header", "status", "field", "type"]) {
      it(`a plain verb calling ${n} is 500 trap, and its catch does not run`, async () => {
        lines.length = 0;
        const res = await call(`plain${n}`, "POST");
        assert.equal(res.status, 500);
        assert.equal(problemCode(await res.text()), "trap");
        assert.ok(
          !lines.some((l) => l.includes("caught")),
          `the catch ran: ${JSON.stringify(lines)}`,
        );
      });
    }

    it("a handle returning {statusCode: 201} is 500 invalid-verb-response", async () => {
      const res = await call("malformed");
      assert.equal(res.status, 500);
      assert.equal(problemCode(await res.text()), "invalid-verb-response");
    });
  });
}

// Both drivers on one scenario table; each fills `answers` for its own server, then the tables are compared.
const answers = new Map<string, Record<string, Awaited<ReturnType<typeof seen>>>>();
describe("the same HTTP verbs on createRunner and on createPool", () => {
  for (const d of drivers) {
    it(`${d.name} answers the table`, async () => {
      const runner = await d.make();
      const m = memoryStore();
      const real = createCore({
        basePath: BASE,
        runner: runner as never,
        ...(d.name === "createRunner" ? { trustedVerbs: true } : {}),
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal: {
          configured: true,
          identityFields: ["authorization"],
          challenge: 'Bearer realm="restact"',
          authenticate: () => Promise.resolve({ principal: ALICE }),
        },
        httpVerbs: {},
      });
      const app = new Hono();
      app.all(`${BASE}/*`, restact(real));
      const server = await listen(app);
      try {
        const out: Record<string, Awaited<ReturnType<typeof seen>>> = {};
        for (const [name, v] of Object.entries(VERBS)) {
          await anchored(server.origin, `a:${name}`);
          const dep = await fetch(
            `${server.origin}${BASE}/act/modules?verb=a:${name}&kind=${v.kind}&${v.query}`,
            { method: "POST", headers: { "content-type": "text/javascript" }, body: v.src },
          );
          assert.equal(dep.status, 201, await dep.text());
          const post = v.kind === "action";
          out[name] = await seen(
            await fetch(`${server.origin}${BASE}/act/a:${name}`, {
              method: post ? "POST" : "GET",
              redirect: "manual",
              body: post ? "x" : null,
            }),
          );
        }
        assert.equal(out.made?.status, 201, "the table holds real answers");
        answers.set(d.name, out);
      } finally {
        await server.close();
        await runner.close();
      }
    });
  }

  it("gives the same status, fields and body", () => {
    const a = answers.get("createRunner");
    const b = answers.get("createPool");
    assert.ok(a && b, "both drivers filled their tables");
    assert.deepEqual(b, a);
  });
});

// #174: the same black box with an HTTP verb that is a wasm component, on the real pool. The byte ops of the
// http-handler fixture are in runner/test/fixtures/wasm/README.md; op 1 sets the status (u16 LE) and returns the rest.
describe("a wasm component HTTP verb over Hono on the real pool (#174)", () => {
  it("deployed with http=true as an action, it answers the status it set with its body", async () => {
    const runner = (await makePool()) as unknown as Closable;
    const m = memoryStore();
    const real = createCore({
      basePath: BASE,
      runner: runner as never,
      etagKey: "k".repeat(32),
      objects: m.objects,
      verbs: m.verbs,
      artifacts: m.artifacts,
      principal: {
        configured: true,
        identityFields: ["authorization"],
        challenge: 'Bearer realm="restact"',
        authenticate: () => Promise.resolve({ principal: ALICE }),
      },
      httpVerbs: {},
    });
    // Counts what reached the core, so a rename of the seam fails this test loudly.
    let served = 0;
    const core: Core = {
      ...real,
      fetch(request, host, target) {
        served++;
        return real.fetch(request, host, target);
      },
    };
    const app = new Hono();
    app.all(`${BASE}/*`, restact(core));
    const server = await listen(app);
    try {
      const wasm = readFileSync(
        new URL("../../runner/test/fixtures/wasm/http-handler.wasm", import.meta.url),
      );
      await anchored(server.origin, "a:h");
      const dep = await fetch(
        `${server.origin}${BASE}/act/modules?verb=${encodeURIComponent("a:h")}&kind=action&http=true`,
        { method: "POST", headers: { "content-type": "application/wasm" }, body: wasm },
      );
      assert.equal(dep.status, 201, await dep.text());
      const before = served;
      const res = await fetch(`${server.origin}${BASE}/act/a:h`, {
        method: "POST",
        body: Uint8Array.from([1, 202, 0, ...new TextEncoder().encode("accepted")]),
      });
      assert.equal(res.status, 202, await res.clone().text());
      assert.equal(await res.text(), "accepted");
      assert.equal(served, before + 1, "the request reached core.fetch");
    } finally {
      await server.close();
      await runner.close();
    }
  });
});
