// ADR 0011 sections 1 and 4 against the real, vendored js_runner.wasm, in process and on the Node pool: what the
// runner's own errors and a verb's refused import become as answers.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { forge, makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { VerbRunner } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import { rig } from "./deploy.helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";

type Sink = (e: { line: string }) => void;
type Driver = {
  name: string;
  make: (onLog: Sink) => Promise<VerbRunner & { close(): Promise<void> }>;
};
const drivers: Driver[] = [
  { name: "in process", make: (onLog) => makeRunner({ onLog }) as never },
  { name: "pool", make: (onLog) => makePool({ onLog }) as never },
];

for (const d of drivers) {
  describe(`real runner and HTTP frames, ${d.name}`, () => {
    let runner: Awaited<ReturnType<Driver["make"]>>;
    const lines: string[] = [];
    before(async () => {
      runner = await d.make((e) => lines.push(e.line));
    });
    after(() => runner.close());
    const mk = () => rig({ runner, httpVerbs: {} });
    const post = (r: ReturnType<typeof mk>, route: string) =>
      r.call("POST", `/${route}`, { as: "alice", body: "x" });

    it("a handle returning {statusCode: 201} is 500 invalid-verb-response", async () => {
      const r = mk();
      await put(r, "a:v", {
        src: "function handle(i){ return { statusCode: 201 }; }",
        query: "http=true",
      });
      await verbProblem(await post(r, "a:v"), 500, "invalid-verb-response");
    });

    // The runner's wire tag from a verb is only ever the verb's own; none of these is the host speaking.
    for (const code of [
      "script-runtime",
      "script-frame",
      "internal",
      "cpu-budget",
      "memory-limit",
      "invalid-verb-response",
    ]) {
      it(`a verb forging ${code} is never taken for the host`, async () => {
        const r = mk();
        await put(r, "a:v", { src: verb(forge(code, "fake")) });
        const res = await post(r, "a:v");
        assert.equal(res.status, 422, await res.clone().text());
      });
      it(`a verb whose setter was refused and then forges ${code} is 500 invalid-verb-response`, async () => {
        const r = mk();
        await put(r, "a:v", {
          src: verb(`try { response.setStatus(299) } catch (e) {} ${forge(code, "fake")}`),
          query: "http=true",
        });
        await verbProblem(await post(r, "a:v"), 500, "invalid-verb-response");
      });
    }

    // H§http-guest: a verb without http holds neither object, so any call of either is a trap. The catch returns
    // 'caught': a catch that ran would answer 200, so the 500 decides that it did not run.
    for (const call of [
      "request.method()",
      "request.header('x')",
      "response.setStatus(201)",
      "response.setHeader('Content-Language', 'en')",
      "response.setContentType('text/plain')",
    ]) {
      it(`${call} in a plain verb is 500 trap, and the verb's catch does not run`, async () => {
        const r = mk();
        await put(r, "a:v", {
          src: verb(`try { ${call} } catch (e) { log('caught'); return 'caught' } return 'ran'`),
        });
        lines.length = 0;
        const b = await verbProblem(await post(r, "a:v"), 500, "trap");
        assert.equal(b.detail, "the verb is not an HTTP verb; deploy it with http=true");
        assert.ok(
          !lines.some((l) => l.includes("caught")),
          `the catch ran: ${JSON.stringify(lines)}`,
        );
      });
    }

    // #939: host.api-root is ambient, so neither http=true nor httpVerbs decides whether apiRoot() answers.
    for (const [name, o, query] of [
      ["an HTTP verb's", { httpVerbs: {} }, "http=true"],
      ["a plain verb's", { httpVerbs: {} }, ""],
      ["on a core without httpVerbs, a verb's", {}, ""],
    ] as const) {
      it(`${name} apiRoot() is the public base path followed by /act, and its log still arrives`, async () => {
        const r = rig({ runner, publicBasePath: "/pub", ...o });
        await put(r, "a:v", { src: verb("log('here'); return apiRoot()"), query });
        lines.length = 0;
        const res = await post(r, "a:v");
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), "/pub/act");
        assert.ok(
          lines.some((l) => l.includes("here")),
          `the log line is missing: ${JSON.stringify(lines)}`,
        );
      });
    }

    it("request has no apiRoot, in an HTTP verb either", async () => {
      const r = rig({ runner, httpVerbs: {} });
      await put(r, "a:v", { src: verb("return typeof request.apiRoot"), query: "http=true" });
      const res = await post(r, "a:v");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "undefined");
    });

    // #130: the real runner's bound object commits only for a status below 400.
    for (const [status, stored] of [
      [201, { n: 2 }],
      [409, { n: 1 }],
    ] as const) {
      it(`an HTTP verb's obj.set then status ${status} ${status < 400 ? "commits" : "is discarded"}`, async () => {
        const r = mk();
        await seed(r.inner, "/a/b", { members: { n: 1 } });
        await put(r, "a/b:v", {
          src: verb(`obj.set('n', 2); response.setStatus(${status}); return 'body';`),
          query: "http=true",
        });
        const res = await post(r, "a/b:v");
        assert.equal(res.status, status, await res.clone().text());
        assert.deepEqual((await r.inner.getObject("/a/b"))?.members, stored);
      });
    }

    it("an HTTP verb's obj.setAtIf is refused unsupported-consistency and stores nothing", async () => {
      const r = mk();
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await put(r, "a/b:v", {
        src: verb(`obj.setAtIf('a/b', 'n', 2, 1); return 'ran'`),
        query: "http=true",
      });
      await verbProblem(await post(r, "a/b:v"), 501, "unsupported-consistency");
      assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 1 });
    });

    // An HTTP verb's undeclared header() is a refusal the verb may catch, unlike the trap of a plain verb.
    it("a caught undeclared header('x') in an HTTP verb answers 200 caught", async () => {
      const r = mk();
      await put(r, "a:v", {
        src: verb("try { request.header('x') } catch (e) { return 'caught' } return 'ran'"),
        query: "http=true",
      });
      const res = await post(r, "a:v");
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "caught");
    });

    // The trap ends the verb at the call, so the loop after it never spins.
    it("a verb that calls response.setStatus before a loop is 500 trap, not a timeout", async () => {
      const r = mk();
      await put(r, "a:v", {
        src: verb("try { response.setStatus(201) } catch (e) {} for (;;) {}"),
        query: "wall_ms=1000",
      });
      await verbProblem(await post(r, "a:v"), 500, "trap");
    });

    // header() has a result type, so a verb can catch its refusal; uncaught, the refusal is the answer.
    it("an uncaught undeclared header('x') is 422 invalid-input with its detail", async () => {
      const r = mk();
      await put(r, "a:v", {
        src: verb("request.header('x'); return 'ran'"),
        query: "http=true",
      });
      const b = await verbProblem(await post(r, "a:v"), 422, "invalid-input");
      assert.equal(b.detail, "the field is not declared in request_headers");
    });
  });
}
