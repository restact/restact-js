import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { ANON, fakeProvider, makeCore, spyStore } from "./helpers.ts";

// #717: the API root is /act and /v1 is retired outright. The ruling is that a request under /v1 is
// answered exactly as any other unserved path, so the oracle here is a sibling path, not a hard-coded body.
const alice = { ...ANON, sub: "alice" };

const PAIRS: [string, string][] = [
  ["/v1/pets/fido", "/nope/pets/fido"],
  ["/v1", "/nope"],
  ["/v1/", "/nope/"],
  ["/v1/modules", "/nope/modules"],
  ["/v1/pets/fido:speak", "/nope/pets/fido:speak"],
  ["/v1/pets/fido:speak/code", "/nope/pets/fido:speak/code"],
  // Look-alike prefixes of the live root: a loosened match must not serve these.
  ["/actx/pets/fido", "/nope/pets/fido"],
  ["/act2", "/nope"],
];

async function snapshot(res: Response) {
  const headers: Record<string, string> = {};
  for (const k of ["content-type", "www-authenticate", "content-location", "allow", "location"]) {
    const v = res.headers.get(k);
    if (v !== null) headers[k] = v;
  }
  return { status: res.status, headers, body: await res.text() };
}

for (const basePath of ["", "/restact"]) {
  for (const mode of ["authenticated", "unauthenticated"] as const) {
    describe(`the retired /v1 root at base ${JSON.stringify(basePath)}, ${mode}`, () => {
      const rig = () => {
        const m = memoryStore();
        const objects = spyStore(m.objects);
        const principal = fakeProvider(() =>
          mode === "authenticated" ? { principal: alice } : { refuse: "unauthorized" as const },
        );
        const core = makeCore({
          basePath,
          objects,
          verbs: m.verbs,
          artifacts: m.artifacts,
          principal,
        });
        const call = (method: string, path: string) =>
          core.fetch(
            new Request(`http://localhost${basePath}${path}`, {
              method,
              headers: { "content-type": "application/json" },
              body: method === "PUT" || method === "POST" ? "{}" : undefined,
            }),
            {},
            `${basePath}${path}`,
          );
        return { call, objects, principal };
      };

      for (const method of ["GET", "HEAD", "PUT", "DELETE", "POST"]) {
        for (const [retired, other] of PAIRS) {
          it(`${method} <base>${retired} answers exactly as ${method} <base>${other}`, async () => {
            const { call } = rig();
            const want = await snapshot(await call(method, other));
            const got = await snapshot(await call(method, retired));
            assert.deepEqual(got, want);
          });
        }
      }

      it("a PUT under /v1 writes nothing and reads nothing from the object store", async () => {
        const { call, objects } = rig();
        await call("PUT", "/v1/pets/fido");
        await call("GET", "/v1/pets/fido");
        assert.deepEqual(objects.calls, []);
      });

      if (mode === "authenticated") {
        it("authenticated: an unserved path is a 404 not-found problem, so the equality above is not vacuous", async () => {
          const { call } = rig();
          const res = await call("GET", "/nope/pets/fido");
          assert.equal(res.status, 404);
          assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
        });

        it("control: the same PUT under /act does reach the object store, so the spy sees a served path", async () => {
          const { call, objects } = rig();
          const res = await call("PUT", "/act/pets/fido");
          assert.equal(res.status, 201);
          assert.ok(objects.calls.length > 0);
        });
      }
    });
  }
}
