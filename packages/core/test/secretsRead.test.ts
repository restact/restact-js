// ADR 0030 section 6: GET, MCP get_object and list_objects, and DELETE at a mount path.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Stored, VerbStore } from "../src/index.ts";
import { lateDeploy, verbIds } from "./cascade.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import {
  assertClean,
  captureLogs,
  type MRig,
  members,
  mounted,
  OWNER_ONLY,
  PUT,
  REF,
  sealed,
  send,
  VALUE,
  VERSION,
} from "./secrets.helpers.ts";

type DropArgs = Parameters<NonNullable<VerbStore["deleteBound"]>>;

const LEGACY = "legacy-planted-VALUE-55";
const PUBLIC_READ = { read: ["public"], write: ["owner"], delete: ["owner"] };

async function born(r: MRig, extra: Record<string, unknown> = {}) {
  // A PUT writes the other members; the value goes through seal.
  if (Object.keys(extra).length > 0) assert.equal((await PUT(r, "alice", extra)).status, 201);
  await sealed(r);
  const v = (await members(r))?.version as string;
  r.b.ops.length = 0;
  r.order.length = 0;
  r.writes.length = 0;
  return v;
}

// tools/call over the MCP endpoint, as the same principal the HTTP request names.
async function tool(r: MRig, name: string, args: unknown, as: string | null = "alice") {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(as === null ? {} : { "x-as": as }) },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {},
    null,
  );
  const text = await res.text();
  r.seen.push(text);
  return JSON.parse(text) as {
    result?: { isError?: boolean; content: { text?: string }[]; structuredContent?: unknown };
  };
}

describe("GET serves metadata only (section 6)", () => {
  it("returns the metadata the owner wrote, never the value", async () => {
    const r = mounted();
    const v = await born(r, { label: "db" });
    const res = await send(r, "GET", REF, "alice");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { label: "db", version: v });
  });

  it("a reader the owner granted sees the version and not the value", async () => {
    const r = mounted();
    await born(r);
    await PUT(r, "alice", { $policy: PUBLIC_READ });
    const got = (await (await send(r, "GET", REF, "bob")).json()) as Record<string, unknown>;
    assert.match(String(got.version), VERSION);
    assert.equal("value" in got, false);
  });

  it("withholds a value stored before the mount was configured, and tags what is shown", async () => {
    const legacy = mounted();
    await seed(legacy.inner, REF, { policy: OWNER_ONLY, members: { label: "a", value: LEGACY } });
    const res = await send(legacy, "GET", REF, "alice");
    const text = await res.text();
    assert.ok(!text.includes(LEGACY), text);
    assert.deepEqual(JSON.parse(text), { label: "a" });
    const twin = mounted();
    await seed(twin.inner, REF, { policy: OWNER_ONLY, members: { label: "a" } });
    assert.equal(
      res.headers.get("etag"),
      (await send(twin, "GET", REF, "alice")).headers.get("etag"),
      "the tag covers what is shown",
    );
  });

  it("a declared property's default or inherit never supplies version", async () => {
    const decl = (pattern: string) => ({
      pattern,
      name: "version",
      inherit: true,
      default: "declared-default",
    });
    const r = mounted({ dataProperties: [decl("vault/{id}"), decl("pets/{id}")] });
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "a" } });
    await seed(r.inner, "/pets/fido", { members: { label: "a" } });
    const control = (await (await send(r, "GET", "/pets/fido", "alice")).json()) as Record<
      string,
      unknown
    >;
    assert.equal(control.version, "declared-default", "the declaration works outside the mount");
    const got = (await (await send(r, "GET", REF, "alice")).json()) as Record<string, unknown>;
    assert.equal(got.version, undefined);
  });
});

describe("MCP goes through the same representation (section 6)", () => {
  it("get_object equals the HTTP GET and holds no value", async (t) => {
    const logs = captureLogs(t);
    const r = mounted({ mcp: true });
    await born(r, { label: "db" });
    const http = await (await send(r, "GET", REF, "alice")).text();
    const out = await tool(r, "get_object", { path: REF });
    assert.notEqual(out.result?.isError, true);
    assert.equal(out.result?.content[0]?.text, http);
    assert.deepEqual(out.result?.structuredContent, JSON.parse(http));
    await assertClean(r, logs);
  });

  it("get_object withholds a legacy stored value", async () => {
    const r = mounted({ mcp: true });
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "a", value: LEGACY } });
    const out = await tool(r, "get_object", { path: REF });
    assert.ok(!JSON.stringify(out).includes(LEGACY), JSON.stringify(out));
    assert.deepEqual(out.result?.structuredContent, { label: "a" });
  });

  it("get_object by a caller who may not read is the HTTP problem", async () => {
    const r = mounted({ mcp: true });
    await born(r);
    const http = await send(r, "GET", REF, "bob");
    const out = await tool(r, "get_object", { path: REF }, "bob");
    assert.equal(out.result?.isError, true);
    const body = JSON.parse(out.result?.content[0]?.text ?? "{}");
    assert.equal(body.status, http.status);
  });

  // list_objects answers 501 on main, so this holds today; it fails the day a listing returns a value.
  it("list_objects never returns a value, stored or legacy", async () => {
    const r = mounted({ mcp: true });
    await born(r);
    await seed(r.inner, "/vault/legacy", { policy: OWNER_ONLY, members: { value: LEGACY } });
    const out = await tool(r, "list_objects", {});
    assert.ok(!JSON.stringify(out).includes(VALUE));
    assert.ok(!JSON.stringify(out).includes(LEGACY));
  });
});

describe("DELETE (section 6)", () => {
  it("deletes the backend ref of the stored version first, then the metadata", async () => {
    const r = mounted({ trackVerbs: true });
    const v = await born(r);
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 204);
    assert.deepEqual(
      r.b.ops.map((o) => [o.op, o.version]),
      [["delete", v]],
    );
    assert.deepEqual(r.order, ["backend.delete", "store.deleteBound"]);
    assert.equal(r.b.kept.size, 0);
    assert.equal(await r.inner.getObject(REF), undefined);
  });

  it("an owner-run verb that lands during the backend delete is 409, and a DELETE after it is gone completes", async () => {
    const r = mounted();
    await born(r);
    const real = r.b.delete.bind(r.b);
    let calls = 0;
    r.b.delete = async (...a) => {
      await real(...a);
      if (calls++ === 0) {
        const late = await lateDeploy(r, REF, "guard", { runsAs: "owner", runsAsBy: "alice" });
        assert.equal(typeof late, "string", "the late deploy committed");
      }
    };
    await assertProblem(await send(r, "DELETE", REF, "alice"), 409, "object-binding");
    assert.equal(calls, 1);
    assert.ok(await r.inner.getObject(REF), "the object stays");
    assert.equal(r.b.kept.size, 0, "its value is already gone");
    const verb = await send(r, "DELETE", REF + ":guard/code", "alice");
    assert.ok(verb.status === 200 || verb.status === 204, "deleting the verb: " + verb.status);
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 204);
    assert.equal(await r.inner.getObject(REF), undefined);
  });

  it("a backend failure is 503 with the metadata and the version left in place", async () => {
    const r = mounted({ trackVerbs: true });
    const v = await born(r);
    r.b.opts.failDelete = true;
    await assertProblem(await send(r, "DELETE", REF, "alice"), 503, "unavailable");
    assert.equal((await members(r))?.version, v);
    assert.deepEqual(r.order, ["backend.delete"], "the store was not asked");
  });

  it("a store failure after the backend delete is 503, and the retry completes", async () => {
    let fail = true;
    const r = mounted({
      verbs: {
        deleteBound: (real, ...a: DropArgs) => {
          if (fail) {
            fail = false;
            throw new Error("db down");
          }
          return real.deleteBound?.(...a) ?? false;
        },
      },
    });
    const v = await born(r);
    await assertProblem(await send(r, "DELETE", REF, "alice"), 503, "unavailable");
    assert.deepEqual(
      r.b.ops.map((o) => [o.op, o.version]),
      [["delete", v]],
      "the backend went first",
    );
    assert.equal(
      (await send(r, "DELETE", REF, "alice")).status,
      204,
      "a backend delete of an absent ref succeeds",
    );
    assert.equal(await r.inner.getObject(REF), undefined);
    assert.equal(r.b.kept.size, 0);
  });

  it("a lost compare-and-set re-reads and deletes the newer version's ref too", async () => {
    let first = true;
    const r = mounted({
      verbs: {
        deleteBound: (real, ...a: DropArgs) => {
          if (first) {
            first = false;
            // a concurrent rotation lands between the read and the delete
            const { version, ...rest } = r.inner.getObject(REF) as Stored;
            const members = { ...rest.members, version: "rotated-meanwhile" };
            r.inner.putObject?.(REF, { ...rest, members }, version);
          }
          return real.deleteBound?.(...a) ?? false;
        },
      },
    });
    const v = await born(r);
    assert.equal((await send(r, "DELETE", REF, "alice")).status, 204);
    assert.deepEqual(
      r.b.ops.filter((o) => o.op === "delete").map((o) => o.version),
      [v, "rotated-meanwhile"],
    );
  });

  it("keeps today's authorization: another caller cannot delete, and the backend is untouched", async () => {
    const r = mounted();
    await born(r);
    const res = await send(r, "DELETE", REF, "bob");
    assert.ok([403, 404].includes(res.status), `refused, not ${res.status}`);
    assert.deepEqual(r.b.ops, []);
    assert.ok(await r.inner.getObject(REF));
  });

  it("an anonymous caller is 401 and the backend is untouched", async () => {
    const r = mounted();
    await born(r);
    assert.equal((await send(r, "DELETE", REF, null)).status, 401);
    assert.deepEqual(r.b.ops, []);
  });
});

describe("DELETE under strict binding (section 6, last sentence)", () => {
  const bornWithVerb = async (r: MRig) => {
    const v = await born(r);
    await put(r, "vault/db:noop");
    assert.deepEqual(await verbIds(r), ["vault/db:noop"], "a verb is anchored at the reference");
    r.order.length = 0;
    r.b.ops.length = 0;
    return v;
  };

  const orders = [
    {
      name: "removes the backend ref, then the verbs and the object together",
      verbs: {},
      order: ["backend.delete", "store.deleteBound"],
    },
    {
      name: "without deleteBound: removes the anchored verbs, then the backend ref, then the object",
      verbs: { deleteBound: undefined },
      order: ["verb.delete", "backend.delete", "store.delete"],
    },
  ];
  for (const { name, verbs, order } of orders) {
    it(name, async () => {
      const r = mounted({ trackVerbs: true, verbs });
      const v = await bornWithVerb(r);
      assert.equal((await send(r, "DELETE", REF, "alice")).status, 204);
      assert.deepEqual(r.order, order);
      assert.deepEqual(
        r.b.ops.map((o) => [o.op, o.version]),
        [["delete", v]],
      );
      assert.deepEqual(await verbIds(r), []);
      assert.equal(await r.inner.getObject(REF), undefined);
    });
  }

  it("a failing precondition is 412 and reaches no backend, verb or store delete", async () => {
    const r = mounted({ trackVerbs: true });
    const v = await bornWithVerb(r);
    const res = await send(r, "DELETE", REF, "alice", undefined, { "if-match": '"stale"' });
    assert.equal(res.status, 412);
    assert.deepEqual(r.b.ops, [], "the backend is untouched");
    assert.deepEqual(r.order, []);
    assert.deepEqual(await verbIds(r), ["vault/db:noop"]);
    assert.equal((await members(r))?.version, v);
  });
});
