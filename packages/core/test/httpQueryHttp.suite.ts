// Declared query parameters (#689) over a real socket on the real js_runner.wasm, shared by the Hono and Express
// adapters, in process and on the Node pool.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { CoreOptions, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { BASE, type Mount } from "./cascadeRefuseHttp.suite.ts";
import { assertProblem } from "./helpers.ts";
import { refused } from "./unknownQuery.helpers.ts";

const who = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});
const DRIVERS = [
  { name: "createRunner", make: () => makeRunner(), trusted: true },
  { name: "createPool", make: () => makePool(), trusted: false },
];
const ECHO = verb(
  "return JSON.stringify({ one: request.query('tag') ?? null, all: request.queryAll('tag') })",
);
const SENT = "?tag=a+b&%74ag=%2Bc&tag=%zz&tag=";
const READ = { one: "a b", all: ["a b", "+c", "%zz", ""] };
const NONE = { one: null, all: [] };

export function httpQuerySuite(adapter: string, mount: Mount) {
  for (const d of DRIVERS) {
    describe(`${adapter}, ${d.name}: declared query parameters`, () => {
      let runner: { close(): Promise<void> };
      let srv: Awaited<ReturnType<Mount>>;
      const ask = (method: string, path: string, body?: string, type = "application/json") =>
        fetch(`${srv.origin}${BASE}${path}`, {
          method,
          headers: { "x-as": "alice", ...(body === undefined ? {} : { "content-type": type }) },
          ...(body === undefined ? {} : { body }),
        });
      const deploy = async (name: string, kind: string, query: string, src: string) => {
        const res = await ask(
          "POST",
          `/act/modules?verb=${encodeURIComponent(`pets/fido:${name}`)}&kind=${kind}&${query}`,
          src,
          "text/javascript",
        );
        assert.equal(res.status, 201, `${name}: ${await res.text()}`);
      };
      before(async () => {
        const r = (await d.make()) as unknown as { close(): Promise<void> };
        runner = r;
        const m = memoryStore();
        srv = await mount(
          createCore({
            basePath: BASE,
            etagKey: "k".repeat(32),
            objects: m.objects,
            verbs: m.verbs,
            artifacts: m.artifacts,
            runner: r as unknown as CoreOptions["runner"],
            ...(d.trusted ? { trustedVerbs: true } : {}),
            httpVerbs: {},
            principal: {
              configured: true,
              identityFields: ["authorization"],
              challenge: 'Bearer realm="restact"',
              authenticate: (req) => Promise.resolve({ principal: who(req.headers.get("x-as")) }),
            },
          }),
        );
        assert.equal((await ask("PUT", "/act/pets/fido", "{}")).status, 201);
      });
      after(async () => {
        await srv?.close();
        await runner?.close();
      });

      for (const [name, kind, method] of [
        ["find", "function", "GET"],
        ["mark", "action", "POST"],
      ] as const) {
        it(`${kind}: reads a declared parameter and its repeats, and refuses another`, async () => {
          await deploy(name, kind, "http=true&request_query=tag", ECHO);
          const send = (q: string) =>
            ask(method, `/act/pets/fido:${name}${q}`, method === "POST" ? "x" : undefined);
          for (const [q, want] of [
            [SENT, READ],
            ["", NONE],
          ] as const) {
            const res = await send(q);
            const text = await res.text();
            assert.equal(res.status, 200, text);
            assert.deepEqual(JSON.parse(text), want, q);
          }
          await refused(await send("?tag=1&other=SENT"), "other", `:${name}`);
        });
      }

      it("an uncaught read of an undeclared name is 422 naming request_query", async () => {
        const src = verb("request.query('secretname'); return 'ran'");
        await deploy("undeclared", "function", "http=true&request_query=tag", src);
        const res = await ask("GET", "/act/pets/fido:undeclared");
        const b = await assertProblem(res, 422, "invalid-input");
        assert.match(String(b.detail), /request_query/);
        assert.doesNotMatch(String(b.detail), /secretname/);
      });

      it("a caught read of an undeclared name is catchable, and * drops the rest", async () => {
        const src = verb(
          "try { request.queryAll('utm') } catch (e) { return 'caught ' + request.query('tag') } return 'ran'",
        );
        await deploy("star", "function", "http=true&request_query=tag,*", src);
        const res = await ask("GET", "/act/pets/fido:star?utm=1&tag=t");
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), "caught t");
      });

      for (const call of ["request.query('tag')", "request.queryAll('tag')"]) {
        it(`${call} in a plain verb is 500 trap`, async () => {
          const name = call.startsWith("request.queryAll") ? "plainall" : "plainone";
          await deploy(
            name,
            "function",
            "",
            verb(`try { ${call} } catch (e) { return 'caught' } return 'ran'`),
          );
          await assertProblem(await ask("GET", `/act/pets/fido:${name}`), 500, "trap");
        });
      }
    });
  }
}
