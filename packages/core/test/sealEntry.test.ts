// Every way to reach a verb other than the seal POST, and discovery. The input of seal is a secret, so none of these
// runs it, and a verb stored under the name never sees it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Core } from "../src/index.ts";
import { accRig } from "./accessor.helpers.ts";
import { composeRig } from "./compose.helpers.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { discovery, listing, routeOf } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { put, putRaw, who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { act, type Ctx, enc, post } from "./native.helpers.ts";
import { implicitRig, objectRig, readOnly } from "./object.helpers.ts";
import {
  backendOf,
  captureLogs,
  DELEGATED,
  MOUNTS,
  mounted,
  OWNER_ONLY,
  VALUE,
} from "./secrets.helpers.ts";
import { dep, KEY, listing as verifiers, whRig } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

const secrets = (backend = backendOf()) => ({ mounts: MOUNTS, backend });
const input = JSON.stringify({ value: VALUE });

// A core with a mount and a verb stored under "seal", off it and on it.
async function planted() {
  const b = backendOf();
  const r = rig({ secrets: secrets(b), mcp: true });
  for (const route of ["pets/{id}:seal", "vault/{id}:seal"]) {
    await putRaw(r, route, { policy: { execute: ["public"] } });
  }
  await put(r, "pets/rex:v");
  r.stub.calls.length = 0;
  return { r, b };
}

describe("core.invoke", () => {
  for (const route of ["pets/fido:seal", "vault/db:seal"]) {
    it(`${route} is not found, and nothing runs`, async (t) => {
      const logs = captureLogs(t);
      const { r, b } = await planted();
      const out = await r.core.invoke(route, enc(input), { principal: who("alice") });
      assert.deepEqual(
        { ok: out.ok, status: out.ok ? 200 : out.status, code: out.ok ? "" : out.code },
        { ok: false, status: 404, code: "not-found" },
      );
      assert.equal(r.stub.calls.length, 0);
      assert.deepEqual(b.ops, []);
      assert.ok(!logs.join("\n").includes(VALUE));
    });
  }

  it("control: another stored verb is invoked", async () => {
    const { r } = await planted();
    const out = await r.core.invoke("pets/rex:v", enc("{}"), { principal: who("alice") });
    assert.equal(out.ok, true);
    assert.equal(r.stub.calls.length, 1);
  });
});

describe("a native verb composing a seal route", () => {
  it("gets not-found, and the stored verb does not run", async () => {
    const codes: string[] = [];
    const b = backendOf();
    const r = composeRig({
      nativeVerbs: [
        act(
          "n:a",
          async (c: Ctx) => {
            try {
              await c.compose("vault/db:seal", enc(input));
              codes.push("ran");
            } catch (e) {
              codes.push((e as { code: string }).code);
            }
            return enc("done");
          },
          { calls: [{ route: "vault/db:seal", kind: "action" }] },
        ),
      ],
      secrets: secrets(b),
    });
    await putRaw(r, "vault/{id}:seal", {
      policy: { execute: ["public"] },
      src: JSON.stringify([["out", "stored-ran"]]),
    });
    const res = await post(r, "n:a");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(codes, ["not-found"]);
    assert.equal(r.stub.calls.length, 0);
    assert.deepEqual(b.ops, []);
  });
});

describe("shape", () => {
  it("does not list seal among the verbs", async () => {
    const r = objectRig({ secrets: secrets() } as never);
    await putRaw(r, "pets/{id}:seal", { policy: { execute: ["public"] } });
    await put(r, "pets/{id}:bark");
    await put(r, "k:go");
    let verbs: string[] | undefined;
    r.use(async (o) => {
      verbs = ((await o.shapeAt?.("pets/fido")) as { verbs: string[] } | undefined)?.verbs;
      return "done";
    });
    const res = await r.call("POST", "/k:go", { as: "alice", body: "{}" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(verbs, ["bark"]);
  });
});

describe("accessors", () => {
  it("the server's seal answers on the mount, and no accessor or stored verb runs", async () => {
    const r = accRig({ secrets: secrets() } as never);
    await putRaw(r, "vault/{id}:set", { declarations: { kind: "action" } });
    await putRaw(r, "vault/{id}:seal", { policy: { execute: ["public"] } });
    const res = await r.call("POST", "/vault/db:seal", { as: "alice", body: input });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.ran, []);
  });
});

type ToolResult = {
  isError?: boolean;
  structuredContent?: { status?: number; restact_code?: string; verbs?: { route: string }[] };
};
async function tool(
  core: Core,
  name: string,
  args: unknown,
  headers: Record<string, string> = {},
): Promise<{ result: ToolResult; text: string }> {
  const res = await core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice", ...headers },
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
  const { result } = JSON.parse(text) as { result?: ToolResult };
  assert.ok(result, text);
  return { result, text };
}

describe("the MCP facet", () => {
  for (const route of ["vault/db:seal", "pets/fido:seal"]) {
    for (const [name, headers] of [
      ["call_action", {}],
      ["call_function", {}],
      ["call_action", { prefer: "respond-async" }],
    ] as const) {
      it(`${name} of ${route}${"prefer" in headers ? " asked to answer later" : ""} is a 404 tool error`, async (t) => {
        const logs = captureLogs(t);
        const { r, b } = await planted();
        const { result, text } = await tool(
          r.core,
          name,
          { route, input: { value: VALUE } },
          headers,
        );
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent?.status, 404);
        assert.equal(result.structuredContent?.restact_code, "not-found");
        assert.equal(r.stub.calls.length, 0);
        assert.deepEqual(b.ops, []);
        assert.ok(!text.includes(VALUE) && !logs.join("\n").includes(VALUE));
      });
    }
  }

  it("list_verbs has no seal entry, stored or the server's", async (t) => {
    captureLogs(t);
    const { r } = await planted();
    const { result } = await tool(r.core, "list_verbs", {});
    const routes = (result.structuredContent?.verbs ?? []).map(routeOf as never) as string[];
    assert.deepEqual(routes, ["pets/rex:v"], "the control verb is listed and no seal is");
  });

  it("control: call_action of another verb runs it", async () => {
    const { r } = await planted();
    const { result } = await tool(r.core, "call_action", { route: "pets/rex:v" });
    assert.notEqual(result.isError, true);
    assert.equal(r.stub.calls.length, 1);
  });
});

describe("a signed delivery to a stored gated seal", () => {
  // The reference is written straight to the store and backend, then a gated verb is deployed and copied to "seal":
  // the deploy route refuses the name, and a record from before the mount holds it.
  async function gated() {
    const rec = recordingLedger({ durable: true });
    const r = whRig({ webhooks: { ledger: rec.ledger } });
    await seed(r.inner, "/vault/db", {
      policy: OWNER_ONLY,
      members: { version: "v1", verifiers: verifiers({ route: "a/b:v", owner: "alice" }) },
    });
    await r.b.put({ path: "/vault/db", version: "v1" }, KEY);
    const d = await dep(r);
    assert.equal(d.status, 201, await d.clone().text());
    const got = await r.innerVerbs.get("a/b", "v");
    assert.ok(got, "the gated verb");
    const { version: _, ...record } = got as typeof got & { version: string };
    for (const pattern of ["a/b", "vault/{id}"]) {
      await r.innerVerbs.put?.({ ...record, pattern, name: "seal" } as never, null);
    }
    r.b.ops.length = 0;
    r.runner.calls.length = 0;
    return { r, rec };
  }

  const body = enc(input);
  const deliver = (r: Awaited<ReturnType<typeof gated>>["r"], path: string) =>
    r.call("POST", path, { headers: signed("github", KEY, body), body: input });

  it("off the mount is 404: nothing runs and no claim is made", async () => {
    const { r, rec } = await gated();
    await assertProblem(await deliver(r, "/a/b:seal"), 404, "not-found");
    assert.equal(r.runner.calls.length, 0);
    assert.deepEqual(rec.claims, []);
    assert.deepEqual(r.b.ops, []);
  });

  it("on the mount the server's verb answers: the anonymous sender is 401", async () => {
    const { r, rec } = await gated();
    await assertProblem(await deliver(r, "/vault/db:seal"), 401, "unauthorized");
    assert.equal(r.runner.calls.length, 0);
    assert.deepEqual(rec.claims, []);
    assert.deepEqual(r.b.ops, []);
  });

  it("control: the same delivery to the gated verb runs and is claimed", async () => {
    const { r, rec } = await gated();
    const res = await deliver(r, "/a/b:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.runner.calls.length, 1);
    assert.equal(rec.claims.length, 1);
  });
});

describe("discovery lists one seal entry per mount pattern", () => {
  const entry = (route: string, maxInputBytes: number) => ({
    route,
    verb: {
      name: "seal",
      kind: "action",
      produces: "application/json",
      capabilities: { maxInputBytes, interfaces: [] },
    },
    ownedByCaller: false,
  });
  const seals = async (r: Rig, as: string | null) =>
    (await listing(r, as))
      .map((e) => ({ ...e, route: routeOf(e) }))
      .filter((e) => e.route.endsWith(":seal"));

  it("to a caller who could call it, with the exact shape", async () => {
    const r = mounted({ mounts: ["vault/{id}", "orgs/{id}/keys/{id}"], maxObjectBytes: 4096 });
    const got = (await seals(r, "alice")).sort((a, b) => a.route.localeCompare(b.route));
    assert.deepEqual(got, [
      entry("orgs/{id}/keys/{id}:seal", 4096),
      entry("vault/{id}:seal", 4096),
    ]);
  });

  for (const [name, as] of [
    ["an anonymous caller", null],
    ["a delegated token", DELEGATED],
  ] as const) {
    it(`not to ${name}`, async () => {
      const r = mounted();
      assert.equal((await seals(r, "alice")).length, 1, "control: listed to alice");
      const headers: Record<string, string> = as === null ? {} : { "x-as": as };
      const res = await r.core.fetch(
        new Request(`http://localhost${BASE}/.well-known/restact`, { headers }),
        {},
        `${BASE}/.well-known/restact`,
      );
      assert.equal(res.status, 200);
      assert.ok(!(await res.text()).includes(":seal"));
    });
  }

  it("not over a read-only object store", async () => {
    const r = mounted({ objects: readOnly });
    assert.deepEqual(await seals(r, "alice"), []);
  });

  it("not on a core with no mount", async () => {
    const r = implicitRig({});
    assert.equal((await discovery(r, "alice")).status, 200);
    assert.deepEqual(await seals(r, "alice"), []);
  });
});
