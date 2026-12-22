// ADR 0031 section 4 over a real socket through an adapter: query gives committed rows while get-at gives the frame's
// own writes. The behaviour is the shared core's; each adapter's test file passes its own mount.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createCore, memoryStore, type Principal } from "../src/index.ts";
import { outOk, type StubCall, stubRunner } from "./helpers.ts";
import { BASE, type Mount } from "./strictHttp.helpers.ts";

type Obj = Record<string, (...a: unknown[]) => unknown>;
const NINE = { tag: "json", val: "9" };

// Writes to a stored path and to one that is not, then queries and reads back.
function runner(path: (n: string) => string) {
  const s = stubRunner(async (c: StubCall) => {
    const o = (c.opts.imports as { object: Obj }).object;
    for (const k of ["b", "new"]) await o.setAt?.(path(k), "n", NINE);
    const page = (await o.query?.("q/", undefined, false, undefined, 100, undefined)) as {
      objects: { path: string; properties: unknown }[];
    };
    return outOk(
      JSON.stringify({
        rows: page.objects.map((x) => [x.path, x.properties]),
        got: await o.getAt?.(path("b"), "n"),
      }),
    );
  });
  return Object.assign(s, { preempts: true, heapCap: true, asyncImports: true, httpFrames: true });
}

export function queryCommittedSuite(label: string, mount: Mount) {
  async function start(t: TestContext) {
    const m = memoryStore();
    const alice: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
    const core = createCore({
      basePath: BASE,
      runner: runner((k) => `q/${k}`),
      etagKey: "k".repeat(32),
      objects: m.objects,
      verbs: m.verbs,
      artifacts: m.artifacts,
      httpVerbs: {},
      principal: {
        configured: true,
        identityFields: ["authorization"],
        challenge: 'Bearer realm="restact"',
        authenticate: () => Promise.resolve({ principal: alice }),
      },
    } as Parameters<typeof createCore>[0]);
    const srv = await mount(core);
    t.after(() => srv.close());
    for (const p of ["/a/b", "/q/b"])
      await m.objects.putObject?.(p, { owner: "alice", members: { n: 1 } }, null);
    const dep = await fetch(
      `${srv.origin}${BASE}/act/modules?verb=a%2Fb%3Av&kind=action&http=true`,
      { method: "POST", headers: { "content-type": "text/javascript" }, body: "x" },
    );
    assert.equal(dep.status, 201, await dep.clone().text());
    return { m, srv };
  }

  describe(`${label}: query reads committed state over HTTP`, () => {
    it("an HTTP verb's held writes show in get-at, not in query, and commit with the answer", async (t) => {
      const { m, srv } = await start(t);
      const res = await fetch(`${srv.origin}${BASE}/act/a/b:v`, { method: "POST", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await res.json(), {
        rows: [["q/b", [["n", { tag: "json", val: "1" }]]]],
        got: NINE,
      });
      assert.deepEqual((await m.objects.getObject("/q/new"))?.members, { n: 9 });
    });
  });
}
