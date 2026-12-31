// ADR 0030 sections 1 to 5: /secrets over HTTP. The names, members, answers, conditions and access of one secret.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoreOptions } from "../src/index.ts";
import { rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem, DISCOVERY, makeCore } from "./helpers.ts";
import {
  backendOf,
  DELEGATED,
  KEY,
  kept,
  NAME,
  OWNER_ONLY,
  REF,
  record,
  type SRig,
  secret,
  secretRig,
  send,
  VALUE,
  VERSION,
} from "./secrets.helpers.ts";

const param = async (res: Response, name: string) => {
  const b = await assertProblem(res, 400, "invalid-input");
  const errors = b.errors as { source: { parameter: string } }[];
  assert.equal(errors[0]?.source.parameter, name);
  assert.ok(!JSON.stringify(b).includes(VALUE), "the parameter's value is not repeated");
};
const share = (r: SRig, $policy: unknown) =>
  secret(r, "PUT", "alice", { $policy }).then((x) => assert.equal(x.status, 200));

describe("the option (section 1)", () => {
  const make = (secrets: unknown, over: object = {}) =>
    makeCore({ secrets, ...over } as unknown as Partial<CoreOptions>);
  const ok = () => backendOf();
  for (const [what, secrets, says] of [
    ["mounts beside a backend", { mounts: ["vault/{id}"], backend: ok() }, /\/secrets/],
    ["mounts alone", { mounts: [] }, /\/secrets/],
    ["no backend", {}, /backend/],
    ["a backend without put", { backend: { ...ok(), put: undefined } }, /backend/],
    ["a backend without resolve", { backend: { ...ok(), resolve: undefined } }, /backend/],
    ["a backend without delete", { backend: { ...ok(), delete: undefined } }, /backend/],
    ["a backend beside a resolver", { backend: ok(), resolve: () => ({ value: "x" }) }, /either/],
  ] as const) {
    it(`${what} is a TypeError`, () => {
      assert.throws(
        () => make(secrets),
        (e) => e instanceof TypeError && says.test(e.message),
      );
    });
  }

  it("needs a writable store with scan", () => {
    for (const gone of [{ scan: undefined }, { putObject: undefined }] as object[]) {
      assert.throws(
        () => rig({ secrets: { backend: ok() }, objects: (i) => ({ ...i, ...gone }) }),
        /secrets\.backend needs a writable objects store with scan/,
      );
    }
  });

  it("advertises secrets-management with a backend alone, and lists no verb for it", async () => {
    const doc = async (secrets?: unknown) => {
      const r = rig(secrets === undefined ? {} : { secrets });
      const q = new Request(`http://localhost${DISCOVERY}`, { headers: { "x-as": "alice" } });
      return (await (await r.core.fetch(q, {}, DISCOVERY)).json()) as {
        service: { features: string[] };
        verbs: unknown[];
      };
    };
    const on = await doc({ backend: ok() });
    assert.ok(on.service.features.includes("secrets-management"));
    assert.deepEqual(on.verbs, []);
    for (const off of [await doc(), await doc({ resolve: () => ({ refuse: "denied" }) })]) {
      assert.ok(!off.service.features.includes("secrets-management"));
    }
  });
});

describe("without a backend /secrets is 404 and stores nothing", () => {
  for (const [what, over] of [
    ["no option", {}],
    ["the host's own lookup", { secrets: { resolve: () => ({ refuse: "denied" }) } }],
  ] as const) {
    it(what, async () => {
      const r = rig(over);
      for (const m of ["GET", "HEAD", "PUT", "DELETE", "POST", "PATCH", "OPTIONS"]) {
        for (const path of ["/secrets", "/secrets/", REF_PATH, "/secrets/a:b", "/secrets/%zz"]) {
          let read = false;
          const sends = m === "PUT" || m === "POST" || m === "PATCH";
          const body = new ReadableStream(
            {
              pull(c) {
                read = true;
                c.enqueue(new TextEncoder().encode(JSON.stringify({ value: VALUE })));
                c.close();
              },
            },
            { highWaterMark: 0 },
          );
          const q = new Request(`http://localhost/restact${path}`, {
            method: m,
            headers: {
              "x-as": "alice",
              "restact-write-scope": "none",
              "content-type": "application/json",
            },
            ...(sends ? { body, duplex: "half" } : {}),
          } as RequestInit);
          const res = await r.core.fetch(q, {}, null);
          assert.equal(res.status, 404, `${m} ${path}`);
          assert.equal(read, false, `${m} ${path}: the body is not read`);
          if (m !== "HEAD") await assertProblem(res, 404, "not-found");
        }
      }
      assert.deepEqual(await r.inner.scan?.("/", undefined, 10), { items: [], more: false });
    });
  }
});
const REF_PATH = `/secrets/${NAME}`;

describe("names and methods (section 2)", () => {
  const BAD = [
    "",
    "a//b",
    "a/",
    "@x",
    "a/@x",
    "a:b",
    "a/b:seal",
    "a%20b",
    "a%3Fb",
    "a%23b",
    "a%25b",
  ];
  BAD.push(
    "%7Bid%7D",
    "a%5Cb",
    "%C3%A9",
    "a%00b",
    "%zz",
    "x".repeat(1025),
    "%40secrets/x",
    "a%2F..%2Fb",
  );
  for (const name of BAD) {
    it(`${JSON.stringify(name.slice(0, 20))} is 400 for every method, before any store call`, async () => {
      const r = secretRig();
      r.spy.calls.length = 0;
      for (const m of ["GET", "HEAD", "PUT", "DELETE", "POST", "PATCH", "OPTIONS"]) {
        const body = m === "PUT" || m === "POST" || m === "PATCH" ? { value: VALUE } : undefined;
        const res = await secret(r, m, "alice", body, name);
        assert.equal(res.status, 400, m);
      }
      assert.deepEqual(r.spy.calls, []);
      assert.deepEqual(r.b.ops, []);
    });
  }

  it("a name is decoded once, and holds the longest path", async () => {
    const r = secretRig();
    await kept(r, "alice", {}, "ws%2Fw1/st~r!pe");
    assert.ok(await record(r, "ws/w1/st~r!pe"));
    const long = "x".repeat(1024);
    await kept(r, "alice", {}, long);
    assert.equal((await secret(r, "GET", "alice", undefined, long)).status, 200);
  });

  it("other methods are 405 with Allow, and OPTIONS is 204 with the same", async () => {
    const r = secretRig();
    for (const [path, allow] of [
      [REF_PATH, "GET, HEAD, PUT, DELETE, OPTIONS"],
      ["/secrets", "GET, HEAD, OPTIONS"],
    ] as const) {
      const none = path === "/secrets" ? ["PUT", "DELETE", "POST", "PATCH"] : ["POST", "PATCH"];
      for (const m of none) {
        const res = await send(r, m, path, "alice", { value: VALUE }, {}, true);
        assert.equal(res.headers.get("allow"), allow);
        await assertProblem(res, 405, "method-not-allowed");
      }
      const o = await send(r, "OPTIONS", path, null, undefined, {}, true);
      assert.equal(o.status, 204);
      assert.equal(o.headers.get("allow"), allow);
    }
    assert.deepEqual(r.b.ops, []);
  });

  it("a CORS preflight is 204 for any name, and only a preflight is", async () => {
    const r = secretRig();
    r.spy.calls.length = 0;
    const asks = { origin: "https://app.example", "access-control-request-method": "PUT" };
    for (const name of ["ws/w1/openai", "a%3Ab", "%40x", "a//b", "%zz"]) {
      const res = await send(r, "OPTIONS", `/secrets/${name}`, null, undefined, asks, true);
      assert.equal(res.status, 204, name);
      assert.equal(res.headers.get("allow"), "GET, HEAD, PUT, DELETE, OPTIONS");
    }
    const list = await send(r, "OPTIONS", "/secrets", null, undefined, asks, true);
    assert.equal(list.headers.get("allow"), "GET, HEAD, OPTIONS");
    // One of the two header fields alone, or another method, makes no preflight.
    const { origin } = asks;
    for (const [m, h] of [
      ["OPTIONS", { origin }],
      ["GET", asks],
    ] as const) {
      const res = await send(r, m, "/secrets/a%3Ab", "alice", undefined, h, true);
      assert.notEqual(res.status, 204);
      assert.ok(res.status === 400 || res.status === 403, `${m} ${res.status}`);
    }
    assert.deepEqual([r.spy.calls, r.b.ops], [[], []]);
  });

  it("a query parameter is refused by name, before any store call and for every caller", async () => {
    const r = secretRig();
    r.spy.calls.length = 0;
    for (const as of ["alice", "bob", null]) {
      for (const m of ["GET", "PUT", "DELETE"]) {
        for (const q of ["value", "_cascade", "meta", "access_token", "input", "prefix"]) {
          const body = m === "PUT" ? { value: "v" } : undefined;
          const res = await secret(r, m, as, body, `${NAME}?${q}=${VALUE}`);
          await param(res, q);
        }
      }
    }
    assert.deepEqual(r.spy.calls, []);
    assert.deepEqual(r.b.ops, []);
  });

  it("a write scope is refused, whatever it holds", async () => {
    const r = secretRig();
    for (const scope of ["none", '"vault"', "junk ("]) {
      for (const m of ["GET", "PUT", "DELETE"]) {
        const body = m === "PUT" ? { value: VALUE } : undefined;
        const res = await secret(r, m, "alice", body, NAME, { "restact-write-scope": scope });
        await assertProblem(res, 400, "invalid-input");
      }
      const list = await send(
        r,
        "GET",
        "/secrets",
        "alice",
        undefined,
        { "restact-write-scope": scope },
        true,
      );
      await assertProblem(list, 400, "invalid-input");
    }
    assert.deepEqual(r.b.ops, []);
  });

  it("a secret and an object of one path are unrelated", async () => {
    const r = secretRig();
    await seed(r.inner, REF, { owner: "bob", members: { value: "plain" } });
    await kept(r);
    assert.deepEqual((await r.inner.getObject(REF))?.members, { value: "plain" });
    assert.equal((await send(r, "DELETE", REF, "bob")).status, 204);
    assert.equal((await secret(r, "GET", "alice")).status, 200);
    // Nor does the secret hold the path, or anything above it, against somebody else.
    for (const path of [REF, "/vault"]) {
      assert.equal((await send(r, "PUT", path, "bob", { n: 1 })).status, 201);
    }
  });
});

describe("members (section 3)", () => {
  it("a create answers 201 and the representation, a later write 200, and the backend holds the value", async () => {
    const r = secretRig();
    const res = await secret(r, "PUT", "alice", {
      value: VALUE,
      connectors: ["/ws/conn", "ws/other"],
      verifiers: [{ route: "/a/b:v", owner: "alice" }],
    });
    assert.equal(res.status, 201);
    const etag = res.headers.get("etag");
    const { version, ...rest } = (await res.json()) as Record<string, unknown>;
    assert.match(String(version), VERSION);
    const lists = {
      connectors: ["ws/conn", "ws/other"],
      verifiers: [{ route: "a/b:v", owner: "alice" }],
    };
    assert.deepEqual(rest, lists);
    assert.deepEqual([...r.b.kept], [[`${REF}|${version}`, VALUE]]);
    const got = await secret(r, "GET", "alice");
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("etag"), etag);
    assert.equal(got.headers.get("cache-control"), "no-store");
    assert.deepEqual(await got.json(), { version, ...lists });
    assert.deepEqual((await record(r))?.members, { version, ...lists });

    const again = await secret(r, "PUT", "alice", { value: "second" });
    assert.equal(again.status, 200);
    const next = (await again.json()) as Record<string, unknown>;
    assert.notEqual(next.version, version);
    assert.deepEqual(next, { version: next.version, ...lists }, "a PUT merges");
    assert.deepEqual([...r.b.kept.values()], ["second"], "the old value is removed");
    const cleared = await secret(r, "PUT", "alice", { connectors: [] });
    assert.deepEqual(await cleared.json(), { ...next, connectors: [] });
  });

  it("a create without a value has no version, and [] for each list", async () => {
    const r = secretRig();
    const res = await secret(r, "PUT", "alice", {});
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { connectors: [], verifiers: [] });
    assert.deepEqual(r.b.ops, []);
    assert.match(await kept(r), VERSION);
  });

  it("a version never repeats, a deleted secret's included", async () => {
    const r = secretRig();
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      seen.add(await kept(r));
      seen.add(await kept(r));
      assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    }
    assert.equal(seen.size, 40);
  });

  const V = JSON.stringify(VALUE);
  for (const [what, body] of [
    ["not JSON", `{"value":${V}`],
    ["a string", V],
    ["an array", `[${V}]`],
    ["null", "null"],
    ["a repeated name", `{"value":${V},"value":${V}}`],
    ["a value that is a number", '{"value":1}'],
    ["a value that is an object", `{"value":{"v":${V}}}`],
    ["a null value", '{"value":null}'],
    ["version", `{"value":${V},"version":"1"}`],
    ["an unknown member", `{"value":${V},"label":"x"}`],
    ["the value as a name", `{${V}:1}`],
    ["ifVersion", `{"value":${V},"ifVersion":"0"}`],
    ["connectors as JSON text", '{"connectors":"[]"}'],
    ["null connectors", '{"connectors":null}'],
    ["a connector that is a number", '{"connectors":[1]}'],
    ["an empty connector", '{"connectors":[""]}'],
    ["a connector that is a verb", '{"connectors":["a:b"]}'],
    ["a connector with an @ segment", '{"connectors":["@secrets/x"]}'],
    ["a connector with an empty segment", '{"connectors":["a//b"]}'],
    ["verifiers as JSON text", '{"verifiers":"[]"}'],
    ["null verifiers", '{"verifiers":null}'],
    ["a verifier without an owner", '{"verifiers":[{"route":"a:b"}]}'],
    ["a verifier with another member", '{"verifiers":[{"route":"a:b","owner":"x","z":1}]}'],
    ["a verifier that is a string", '{"verifiers":["a:b"]}'],
    ["a null policy", '{"$policy":null}'],
    ["a policy without read", '{"$policy":{"write":["owner"]}}'],
    ["an empty policy", '{"$policy":{}}'],
    ["a policy with an empty list", '{"$policy":{"read":["owner"],"write":[]}}'],
    ["a policy with the value as a member", `{"$policy":{"read":["owner"],${V}:["owner"]}}`],
    ["a policy with list", '{"$policy":{"read":["owner"],"list":["owner"]}}'],
    ["a policy with publish", '{"$policy":{"read":["owner"],"publish":["owner"]}}'],
    ["a policy with inherit true", '{"$policy":{"read":["owner"],"inherit":true}}'],
    ["a prop: matcher", '{"$policy":{"read":["prop:owner"]}}'],
    ["a null owner", '{"$owner":null}'],
  ] as const) {
    it(`${what} is 400, at a free name and at a stored one, and nothing is stored`, async () => {
      const r = secretRig();
      const at = async () => {
        const res = await secret(r, "PUT", "alice", body);
        assert.ok(!(await res.clone().text()).includes(VALUE));
        await assertProblem(res, 400, "invalid-input");
      };
      await at();
      assert.equal(await record(r), undefined);
      assert.deepEqual(r.b.ops, []);
      await kept(r);
      const before = await record(r);
      const ops = r.b.ops.length;
      await at();
      assert.deepEqual(await record(r), before);
      assert.equal(r.b.ops.length, ops);
    });
  }

  it("inherit: false is taken", async () => {
    const r = secretRig();
    await kept(r, "alice", { $policy: { ...OWNER_ONLY, inherit: false } });
    assert.equal((await record(r))?.policy?.inherit, false);
  });

  it("415 for another media type, 413 over the request cap and over the record cap", async () => {
    const r = secretRig({ maxObjectBytes: 200 });
    const text = await secret(r, "PUT", "alice", VALUE, NAME, { "content-type": "text/plain" });
    await assertProblem(text, 415, "invalid-input");
    await assertProblem(
      await secret(r, "PUT", "alice", { value: "x".repeat(300) }),
      413,
      "payload-too-large",
    );
    await kept(r, "alice", { connectors: ["c".repeat(100)] });
    const ops = r.b.ops.length;
    const grow = { value: "x", verifiers: [{ route: "r".repeat(80), owner: "alice" }] };
    await assertProblem(await secret(r, "PUT", "alice", grow), 413, "object-too-large");
    assert.equal(r.b.ops.length, ops, "nothing was sent to the backend");
  });

  // `{"value":""}` takes 12 bytes of the body.
  it("takes a value that fills the request cap, and refuses one byte more before authority", async () => {
    const r = secretRig({ maxObjectBytes: 400 });
    const most = "x".repeat(388);
    await kept(r, "alice", { value: most });
    assert.deepEqual([...r.b.kept.values()], [most]);
    const ops = r.b.ops.length;
    for (const value of [`${most}x`, `${"é".repeat(194)}x`]) {
      for (const [who, name] of [
        ["alice", NAME],
        ["bob", NAME],
        ["bob", `${NAME}-free`],
      ] as const) {
        const res = await secret(r, "PUT", who, { value }, name);
        await assertProblem(res, 413, "payload-too-large");
      }
    }
    assert.equal(r.b.ops.length, ops, "nothing was sent to the backend");
  });

  it("the same value sent twice makes two versions and two tags", async () => {
    const r = secretRig();
    const put = async () => {
      const res = await secret(r, "PUT", "alice", { value: VALUE });
      const { version } = (await res.json()) as { version: string };
      return { version, etag: res.headers.get("etag") as string };
    };
    const [a, b] = [await put(), await put()];
    assert.notEqual(a.version, b.version);
    assert.notEqual(a.etag, b.etag);
    assert.deepEqual([...r.b.kept.keys()], [`${REF}|${b.version}`]);
    const stale = await secret(r, "PUT", "alice", { value: VALUE }, NAME, { "if-match": a.etag });
    await assertProblem(stale, 412, "precondition-failed");
  });

  it("a declared property adds, hides and defaults nothing", async () => {
    // The pattern covers the record's internal key, /@secrets/vault/db.
    const decl = (name: string, more: object) => ({ pattern: "{id}/vault/{id}", name, ...more });
    const r = secretRig({
      dataProperties: [
        decl("version", { inherit: true, default: "declared" }),
        decl("connectors", { acl: { read: ["sub:nobody"] }, final: true }),
        decl("verifiers", { scope: "shared" }),
      ],
    });
    const res = await secret(r, "PUT", "alice", { connectors: ["c"], verifiers: [] });
    assert.deepEqual(await res.json(), { connectors: ["c"], verifiers: [] });
    assert.equal((await secret(r, "PUT", "alice", { connectors: ["d"] })).status, 200);
  });

  it("site checks do not judge a secret", async () => {
    let asked = 0;
    const r = secretRig({ siteChecks: [{ under: "/", check: () => void asked++ }] });
    await kept(r);
    assert.equal((await secret(r, "GET", "alice")).status, 200);
    assert.equal(asked, 0);
    // The control: the same check does judge an object.
    await send(r, "PUT", REF, "alice", { n: 1 });
    assert.notEqual(asked, 0);
  });
});

describe("conditional requests (section 4)", () => {
  const tag = async (r: SRig) => (await secret(r, "GET", "alice")).headers.get("etag") as string;
  const put = (
    r: SRig,
    h: Record<string, string>,
    body: unknown = { value: "next" },
    as = "alice",
  ) => secret(r, "PUT", as, body, NAME, h);

  it("the tag is strong, moves with the value, a list and the policy, and is the secret's own", async () => {
    const r = secretRig();
    await kept(r);
    const seen = [await tag(r)];
    assert.match(seen[0] as string, /^"[^"]+"$/);
    await kept(r);
    seen.push(await tag(r));
    await secret(r, "PUT", "alice", { connectors: ["c"] });
    seen.push(await tag(r));
    await share(r, { ...OWNER_ONLY, read: ["owner", "sub:bob"] });
    seen.push(await tag(r));
    assert.equal(new Set(seen).size, 4);
    // Another secret, and an object at the same path, with the same members, owner and policy.
    const { members, owner, policy } = (await record(r)) as never as Record<string, never>;
    await seed(r.inner, "/@secrets/vault/twin", { members, owner, policy });
    await seed(r.inner, REF, { members, owner, policy });
    const twin = await secret(r, "GET", "alice", undefined, "vault/twin");
    const object = await send(r, "GET", REF, "alice");
    for (const x of [twin, object]) {
      assert.equal(x.status, 200);
      assert.notEqual(x.headers.get("etag"), seen[3]);
    }
  });

  it("If-None-Match gives 304, and create-only is 412 on a stored secret", async () => {
    const r = secretRig();
    assert.equal((await put(r, { "if-none-match": "*" })).status, 201);
    await assertProblem(await put(r, { "if-none-match": "*" }), 412, "precondition-failed");
    const t = await tag(r);
    const res = await secret(r, "GET", "alice", undefined, NAME, { "if-none-match": t });
    assert.equal(res.status, 304);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  it("If-Match admits the current tag alone, on PUT and DELETE, and a refusal reaches no backend", async () => {
    const r = secretRig();
    await assertProblem(await put(r, { "if-match": "*" }), 412, "precondition-failed");
    await kept(r);
    const old = await tag(r);
    assert.equal((await put(r, { "if-match": old })).status, 200);
    const ops = r.b.ops.length;
    await assertProblem(await put(r, { "if-match": old }), 412, "precondition-failed");
    const del = await secret(r, "DELETE", "alice", undefined, NAME, { "if-match": old });
    await assertProblem(del, 412, "precondition-failed");
    assert.equal(r.b.ops.length, ops);
    const now = await tag(r);
    assert.equal(
      (await secret(r, "DELETE", "alice", undefined, NAME, { "if-match": now })).status,
      204,
    );
  });

  it("a rotation that races another write is decided again, and its value is removed", async () => {
    let race: (() => void) | undefined;
    const r = secretRig({
      objects: (i) => ({
        ...i,
        putObject: (p, n, v) => {
          const go = race;
          race = undefined;
          go?.();
          return i.putObject?.(p, n, v) ?? false;
        },
      }),
    });
    await kept(r);
    const t = await tag(r);
    const { version: _v, ...now } = (await record(r)) as NonNullable<
      Awaited<ReturnType<typeof record>>
    >;
    race = () => {
      const cur = r.inner.getObject(KEY) as { version: string };
      r.inner.putObject?.(
        KEY,
        { ...now, members: { ...now.members, connectors: ["raced"] } },
        cur.version,
      );
    };
    await assertProblem(await put(r, { "if-match": t }), 412, "precondition-failed");
    assert.deepEqual(
      [...r.b.kept.values()],
      [VALUE],
      "the loser's value is gone, the current one stays",
    );
  });

  it("a writer who may not read: If-Match never matches, a list never hits, * is judged on existence", async () => {
    const r = secretRig();
    await kept(r);
    await share(r, { ...OWNER_ONLY, write: ["owner", "sub:bob"], delete: ["owner", "sub:bob"] });
    const t = await tag(r);
    const never: Record<string, string>[] = [
      { "if-match": t },
      { "if-match": "*" },
      { "if-none-match": "*" },
    ];
    for (const h of never) {
      await assertProblem(await put(r, h, { value: "x" }, "bob"), 412, "precondition-failed");
    }
    const res = await put(r, { "if-none-match": t }, { value: "bobs" }, "bob");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), null);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ["version"]);
    const list = await put(r, {}, { connectors: ["c"] }, "bob");
    assert.deepEqual([list.status, await list.json()], [200, {}]);
    assert.equal((await secret(r, "DELETE", "bob")).status, 204);
  });

  it("Idempotency-Key and Prefer: respond-async change nothing and record nothing", async () => {
    const r = secretRig();
    const h = { "idempotency-key": "k1", prefer: "respond-async" };
    assert.equal((await put(r, h)).status, 201);
    assert.equal((await put(r, h)).status, 200, "a repeat runs again");
  });
});

describe("access (section 5)", () => {
  it("a secret is born owner-only, and the owner shares it later", async () => {
    const r = secretRig();
    await kept(r);
    assert.deepEqual((await record(r))?.policy, OWNER_ONLY);
    assert.equal((await record(r))?.owner, "alice");
    const res = await secret(r, "PUT", "alice", { $policy: { ...OWNER_ONLY, read: ["sub:bob"] } });
    assert.deepEqual([res.status, await res.json()], [200, {}], "an owner who may no longer read");
    assert.equal((await secret(r, "GET", "bob")).status, 200);
  });

  it("a broader creating policy is 400, before the precondition and with nothing created", async () => {
    const r = secretRig();
    const wide = [
      { read: ["public"] },
      { write: ["owner"] },
      { ...OWNER_ONLY, delete: ["sub:bob"] },
    ];
    for (const $policy of wide) {
      const res = await secret(r, "PUT", "alice", { value: VALUE, $policy }, NAME, {
        "if-match": "*",
      });
      await assertProblem(res, 400, "invalid-input");
    }
    assert.equal(await record(r), undefined);
    assert.deepEqual(r.b.ops, []);
  });

  it("a creating policy that names read alone stands: the lists it omits are the owner's", async () => {
    const r = secretRig();
    const $policy = { read: ["owner"] };
    assert.equal((await secret(r, "PUT", "alice", { value: VALUE, $policy })).status, 201);
    assert.deepEqual((await record(r))?.policy, $policy);
    assert.equal((await secret(r, "PUT", "alice", { value: "v2" })).status, 200);
  });
  it("a write list without the owner refuses the owner's value before the backend", async () => {
    const r = secretRig();
    assert.equal((await secret(r, "PUT", "alice", { value: VALUE })).status, 201);
    await share(r, { read: ["owner"], write: ["sub:bob"] });
    const before = await record(r);
    const ops = r.b.ops.length;
    await assertProblem(await secret(r, "PUT", "alice", { value: "v2" }), 403, "forbidden");
    assert.equal(r.b.ops.length, ops);
    assert.deepEqual(await record(r), before);
  });
  it("a caller who may not read is answered as at a free name, on every method", async () => {
    const r = secretRig();
    await kept(r);
    const before = await record(r);
    const ops = r.b.ops.length;
    const shape = async (res: Response) => {
      const s = await snapshot(res);
      return { ...s, body: s.body.replace(/"instance":"[^"]*"/, "") };
    };
    for (const m of ["GET", "HEAD", "DELETE"]) {
      const hidden = await shape(await secret(r, m, "bob"));
      assert.equal(hidden.status, 404);
      assert.deepEqual(hidden, await shape(await secret(r, m, "bob", undefined, "vault/no")));
    }
    await assertProblem(await secret(r, "PUT", "bob", { value: "x" }), 404, "not-found");
    const wide = { value: "x", $policy: { read: ["public"] } };
    for (const name of [NAME, "vault/no"]) {
      await assertProblem(await secret(r, "PUT", "bob", wide, name), 400, "invalid-input");
    }
    assert.deepEqual(await record(r), before);
    assert.equal(r.b.ops.length, ops);
  });

  it("a reader without the authority is 403, and only the owner changes the policy", async () => {
    const r = secretRig();
    await kept(r);
    await share(r, { ...OWNER_ONLY, read: ["owner", "sub:bob"] });
    const ops = r.b.ops.length;
    await assertProblem(await secret(r, "PUT", "bob", { value: "x" }), 403, "forbidden");
    await assertProblem(await secret(r, "DELETE", "bob"), 403, "forbidden");
    await share(r, { ...OWNER_ONLY, read: ["owner", "sub:bob"], write: ["owner", "sub:bob"] });
    for (const body of [
      { $policy: OWNER_ONLY },
      { value: "x", $policy: OWNER_ONLY },
      { $owner: "bob" },
    ]) {
      await assertProblem(await secret(r, "PUT", "bob", body), 403, "forbidden");
    }
    assert.equal(r.b.ops.length, ops);
    assert.equal((await secret(r, "PUT", "bob", { value: "x" })).status, 200);
    assert.equal((await record(r))?.owner, "alice");
    assert.equal((await secret(r, "PUT", "alice", { $owner: "alice" })).status, 200);
  });

  it("an object or a verb somebody else creates above it later gives them nothing", async () => {
    const r = secretRig({ objectBinding: "strict" });
    await kept(r);
    const before = await record(r);
    assert.equal((await send(r, "PUT", "/vault", "bob", { n: 1 })).status, 201);
    const anchored = await deploy(r, "vault:v", { as: "bob" });
    assert.equal(anchored.status, 201, await anchored.clone().text());
    await assertProblem(await secret(r, "GET", "bob"), 404, "not-found");
    for (const body of [{ $policy: OWNER_ONLY }, { value: "x" }]) {
      await assertProblem(await secret(r, "PUT", "bob", body), 404, "not-found");
    }
    await assertProblem(await secret(r, "DELETE", "bob"), 404, "not-found");
    assert.deepEqual(await record(r), before);
    assert.equal((await secret(r, "PUT", "alice", { $policy: OWNER_ONLY })).status, 200);
  });

  it("an anonymous write is 401, and an anonymous read goes by the policy", async () => {
    const r = secretRig();
    await kept(r);
    for (const name of [NAME, "vault/no"]) {
      await assertProblem(await secret(r, "PUT", null, { value: "x" }, name), 401, "unauthorized");
      await assertProblem(await secret(r, "DELETE", null, undefined, name), 401, "unauthorized");
    }
    assert.equal((await secret(r, "GET", null)).status, 404);
    await share(r, { ...OWNER_ONLY, read: ["public"] });
    const res = await secret(r, "GET", null);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  it("a delegated token may not send a value, and otherwise acts within the policy", async () => {
    const r = secretRig();
    for (const name of [NAME, "vault/no"]) {
      await assertProblem(
        await secret(r, "PUT", DELEGATED, { value: VALUE }, name),
        403,
        "delegation-bound",
      );
      if (name === NAME) await kept(r);
    }
    assert.equal((await secret(r, "GET", DELEGATED)).status, 200);
    assert.equal((await secret(r, "PUT", DELEGATED, { connectors: ["c"] })).status, 200);
  });

  it("without authentication every caller is the anonymous owner", async () => {
    const r = secretRig({ configured: false });
    await kept(r, null);
    assert.equal((await record(r))?.owner, null);
    assert.equal((await secret(r, "GET", null)).status, 200);
    assert.equal((await secret(r, "DELETE", null)).status, 204);
  });

  it("another owner's object below the name refuses the create last, after the quota", async () => {
    const r = secretRig({ objectBinding: "strict", ownerQuota: { objects: 1 } });
    await seed(r.inner, "/vault/db/below", { owner: "bob" });
    await assertProblem(await secret(r, "PUT", "alice", { value: VALUE }), 409, "ancestor-claim");
    assert.deepEqual(r.b.ops, []);
    // Another owner's secret below, and an object above or at the name, do not.
    await kept(r, "carol", {}, "vault/k/below");
    await seed(r.inner, "/vault/k", { owner: "dave" });
    await kept(r, "alice", {}, "vault/k");
    // alice now holds her one object.
    await assertProblem(await secret(r, "PUT", "alice", { value: VALUE }), 429, "quota");
    assert.equal(r.b.kept.size, 2);
  });

  it("a create asks mayCreate with the name as a path, and a refusal stores and sends nothing", async () => {
    const asked: [string | null, string][] = [];
    const mayCreate = (p: { sub: string | null }, path: string) => {
      asked.push([p.sub, path]);
      return p.sub === "alice" && path === REF;
    };
    const r = secretRig({ mayCreate });
    for (const body of [{ value: VALUE }, { connectors: ["c"] }]) {
      await assertProblem(await secret(r, "PUT", "bob", body), 403, "forbidden");
    }
    await assertProblem(
      await secret(r, "PUT", "alice", { value: VALUE }, "vault/no"),
      403,
      "forbidden",
    );
    assert.equal(await record(r), undefined);
    assert.equal(await record(r, "vault/no"), undefined);
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(asked, [
      ["bob", REF],
      ["bob", REF],
      ["alice", "/vault/no"],
    ]);
    // An object at the same path is asked about in the same way.
    asked.length = 0;
    await assertProblem(await send(r, "PUT", REF, "bob", { n: 1 }), 403, "forbidden");
    assert.deepEqual(asked, [["bob", REF]]);

    await kept(r);
    asked.length = 0;
    await kept(r);
    assert.equal((await secret(r, "PUT", "alice", { connectors: ["c"] })).status, 200);
    assert.deepEqual(asked, [], "a stored secret its caller may write is not asked about");
  });

  it("mayCreate answers for a secret the caller may not read as for a free name", async () => {
    for (const admits of [false, true]) {
      const r = secretRig({
        mayCreate: (p: { sub: string | null }) => admits || p.sub === "alice",
      });
      await kept(r);
      const before = await record(r);
      const ops = r.b.ops.length;
      const hidden = await secret(r, "PUT", "bob", { value: "x" });
      if (admits) await assertProblem(hidden, 404, "not-found");
      else {
        const free = await snapshot(await secret(r, "PUT", "bob", { value: "x" }, "vault/no"));
        const got = await snapshot(hidden);
        const strip = (s: string) => s.replace(/"instance":"[^"]*"/, "");
        assert.equal(got.status, 403);
        assert.deepEqual({ ...got, body: strip(got.body) }, { ...free, body: strip(free.body) });
      }
      assert.deepEqual(await record(r), before);
      assert.equal(r.b.ops.length, ops);
    }
  });

  it("mayCreate refuses after the quota and before the objects below the name are read", async () => {
    const r = secretRig({
      objectBinding: "strict",
      ownerQuota: { objects: 1 },
      mayCreate: (_p: unknown, path: string) => path !== REF,
    });
    await seed(r.inner, "/vault/db/below", { owner: "bob" });
    await assertProblem(await secret(r, "PUT", "alice", { value: VALUE }), 403, "forbidden");
    await kept(r, "alice", {}, "vault/k");
    await assertProblem(await secret(r, "PUT", "alice", { value: VALUE }), 429, "quota");
  });

  it("a secret counts as one object of its owner, without its value", async () => {
    const r = secretRig({ ownerQuota: { objects: 1 } });
    await kept(r);
    await assertProblem(await send(r, "PUT", "/pets/x", "alice", { n: 1 }), 429, "quota");
    assert.equal((await r.inner.usage?.("alice"))?.objects, 1);
    await secret(r, "DELETE", "alice");
    assert.equal((await send(r, "PUT", "/pets/x", "alice", { n: 1 })).status, 201);
  });
});
