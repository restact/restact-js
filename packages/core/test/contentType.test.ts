import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PATH, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";

const target = `${BASE}/act${PATH}`;
const bytes: Uint8Array<ArrayBuffer> = new TextEncoder().encode('{"n":1}');

// A string body makes Request add text/plain itself, so bytes are the only way to send no Content-Type.
function put(
  r: ReturnType<typeof rig>,
  contentType: string | null,
  body: Uint8Array<ArrayBuffer> = bytes,
) {
  const headers: Record<string, string> = { "x-as": "bob" };
  if (contentType !== null) headers["content-type"] = contentType;
  return r.core.fetch(
    new Request(`http://localhost${target}`, { method: "PUT", headers, body }),
    {},
    target,
  );
}

const refused = [
  null,
  "",
  "text/plain",
  "application/octet-stream",
  "application/json, text/plain",
  "application/json; charset=utf-8, text/plain",
  "application/jsonx",
  "json",
  "application/json; charset=utf-16",
  'application/json; charset="latin1"',
];

describe("PUT Content-Type (draft §object-noun)", () => {
  for (const ct of refused) {
    it(`refuses a non-empty body with Content-Type ${JSON.stringify(ct)}: 415 before any store call`, async () => {
      const r = rig();
      await assertProblem(await put(r, ct), 415, "invalid-input");
      assert.deepEqual(r.spy.calls, []);
    });
  }

  it("gives the same 415 at an existing path the caller may not read", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: { read: ["owner"], write: ["public"] } });
    const res = await snapshot(await put(r, "text/plain"));
    assert.deepEqual(res, await snapshot(await put(rig(), "text/plain")));
    assert.equal(res.status, 415);
    assert.deepEqual(r.spy.calls, []);
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  it("answers 415 ahead of 413 for an oversize body that is not JSON", async () => {
    const r = rig({ maxObjectBytes: 4 });
    await assertProblem(await put(r, "text/plain"), 415, "invalid-input");
  });

  for (const ct of [
    "application/json",
    "Application/JSON",
    "text/json",
    "application/vnd.example+json",
    "application/json; charset=utf-8",
    'application/json; Charset="UTF-8"',
    'application/json; x="a,b"',
  ]) {
    it(`accepts Content-Type ${JSON.stringify(ct)}`, async () => {
      assert.equal((await put(rig(), ct)).status, 201);
    });
  }
});
