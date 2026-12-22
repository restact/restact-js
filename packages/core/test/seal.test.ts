// The server-provided seal action on a secrets mount (restact#294, restact#348): what it answers, what ifVersion
// compares, and every request it refuses before anything is read or written.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { losing, readOnly } from "./object.helpers.ts";
import {
  captureLogs,
  DELEGATED,
  type MRig,
  members,
  mounted,
  OWNER_ONLY,
  PUT,
  REF,
  SEAL,
  sealed,
  send,
  VALUE,
  VERSION,
} from "./secrets.helpers.ts";
import { SCOPE403, scopeOf } from "./writeScope.helpers.ts";

const puts = (r: MRig) => r.b.ops.filter((o) => o.op === "put");
const stored = (r: MRig, path = REF) => r.inner.getObject(path);
const forget = (r: MRig) => {
  r.b.ops.length = 0;
  r.writes.length = 0;
  r.spy.calls.length = 0;
};

async function problem(res: Response, status: number, code: string, detail?: string) {
  const body = await assertProblem(res, status, code);
  if (detail !== undefined) assert.equal(body.detail, detail);
  return body;
}

// A body that records whether anything asked for it, and fails the read if something did.
function unread() {
  let pulled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulled = true;
        c.error(new Error("the body was read"));
      },
    },
    { highWaterMark: 0 },
  );
  return { body, read: () => pulled };
}

// One request the rig cannot build: a stream body.
function raw(
  r: MRig,
  path: string,
  as: string | null,
  headers: Record<string, string>,
  body: ReadableStream<Uint8Array>,
  method = "POST",
) {
  const target = `${BASE}/act${path}`;
  return r.core.fetch(
    new Request(`http://localhost${target}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(as === null ? {} : { "x-as": as }),
        ...headers,
      },
      body,
      duplex: "half",
    } as RequestInit),
    {},
    target,
  );
}

// Nothing was asked of the store or the backend, and nothing new is stored.
async function untouched(r: MRig, path = REF, was: unknown = undefined) {
  assert.deepEqual(r.spy.calls, [], "no store call");
  assert.deepEqual(r.b.ops, [], "no backend call");
  assert.deepEqual((await stored(r, path))?.members, was);
}

describe("a successful seal", () => {
  it("creates and rotates, answering 200 with the version alone and no entity tag", async () => {
    const r = mounted();
    const first = await SEAL(r, "alice", { value: VALUE });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "application/json");
    assert.equal(first.headers.get("etag"), null);
    const v1 = (await first.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(v1), ["version"]);
    assert.match(String(v1.version), VERSION);
    assert.deepEqual((await stored(r))?.policy, OWNER_ONLY);
    const v2 = await sealed(r, "alice", `${VALUE}-2`);
    assert.notEqual(v2, v1.version);
    assert.deepEqual(await members(r), { version: v2 });
    assert.deepEqual(
      r.b.ops.filter((o) => o.op === "delete").map((o) => o.version),
      [v1.version],
      "the old backend version is deleted",
    );
  });

  it("is checked by no Content-Type", async () => {
    const r = mounted();
    const res = await SEAL(r, "alice", { value: VALUE }, REF, { "content-type": "text/plain" });
    assert.equal(res.status, 200, await res.clone().text());
  });

  it("reads a percent-encoded name as the same name", async () => {
    const r = mounted();
    const res = await send(r, "POST", `${REF}:%73eal`, "alice", { value: VALUE });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(puts(r).length, 1);
  });

  it("works on every configured pattern", async () => {
    const r = mounted({ mounts: ["vault/{id}", "orgs/{id}/keys/{id}"] });
    await sealed(r, "alice", VALUE, "/vault/a");
    await sealed(r, "alice", VALUE, "/orgs/o1/keys/k1");
    assert.equal(puts(r).length, 2);
  });
});

describe("ifVersion", () => {
  // bob may write alice's reference and may not read it.
  const BLIND = { read: ["owner"], write: ["owner", "sub:bob"], delete: ["owner"] };
  const READS = { read: ["owner", "sub:bob"], write: ["owner", "sub:bob"], delete: ["owner"] };

  // 412 with no backend call and no write.
  async function mismatch(r: MRig, as: string, ifVersion: string, path = REF) {
    const was = (await stored(r, path))?.members;
    forget(r);
    await problem(await SEAL(r, as, { value: VALUE, ifVersion }, path), 412, "precondition-failed");
    assert.deepEqual(r.b.ops, [], "nothing is forwarded");
    assert.deepEqual(r.writes, []);
    assert.deepEqual((await stored(r, path))?.members, was);
  }

  it('a free path matches "0" and nothing else', async () => {
    const r = mounted();
    await mismatch(r, "alice", "some-version");
    await mismatch(r, "alice", "");
    await sealed(r, "alice", VALUE, REF, { ifVersion: "0" });
  });

  it('a stranger to an existing reference is compared with "0", as at a free path', async () => {
    const r = mounted();
    const v = await sealed(r);
    for (const guess of [v, "wrong"]) await mismatch(r, "bob", guess);
    await mismatch(mounted(), "bob", v, "/vault/free");
    forget(r);
    await problem(await SEAL(r, "bob", { value: VALUE, ifVersion: "0" }), 404, "not-found");
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(r.writes, []);
  });

  it("a caller who may write and may not read is 412 whatever it sends", async () => {
    const r = mounted();
    const v = await sealed(r);
    assert.ok((await PUT(r, "alice", { $policy: BLIND })).status < 300);
    for (const guess of [v, "0", "wrong"]) await mismatch(r, "bob", guess);
    await sealed(r, "bob", "bob-rotates"); // the control: without ifVersion bob's write lands
  });

  for (const who of ["alice", "bob"]) {
    it(`${who}, who reads and writes, rotates only at the exact version`, async () => {
      const r = mounted();
      const v = await sealed(r);
      assert.ok((await PUT(r, "alice", { $policy: READS })).status < 300);
      for (const guess of ["0", "wrong", `${v} `]) await mismatch(r, who, guess);
      const next = await sealed(r, who, "rotated", REF, { ifVersion: v });
      assert.notEqual(next, v);
      await mismatch(r, who, v);
    });
  }

  it('a reference with no version matches "0" only', async () => {
    const r = mounted();
    assert.equal((await PUT(r, "alice", { label: "db" })).status, 201);
    await mismatch(r, "alice", "wrong");
    await sealed(r, "alice", VALUE, REF, { ifVersion: "0" });
  });

  it("a version stored as another type matches nothing", async () => {
    const r = mounted();
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { version: 5 } });
    for (const guess of ["5", "0"]) await mismatch(r, "alice", guess);
    await sealed(r); // without ifVersion the planted member is replaced
  });

  it("a reader without write is 403 before the comparison, matching or not", async () => {
    const r = mounted();
    const v = await sealed(r);
    const read = { read: ["owner", "sub:bob"], write: ["owner"], delete: ["owner"] };
    assert.ok((await PUT(r, "alice", { $policy: read })).status < 300);
    for (const guess of [v, "wrong"]) {
      forget(r);
      await problem(await SEAL(r, "bob", { value: VALUE, ifVersion: guess }), 403, "forbidden");
      assert.deepEqual(r.b.ops, []);
      assert.deepEqual(r.writes, []);
    }
  });
});

describe("two seals racing for one reference", () => {
  // Runs `between` once, after the loser's comparison and backend put and before its compare-and-set.
  function racing() {
    let between: (() => Promise<void>) | undefined;
    const r = mounted({
      objects: (i): ObjectStore => ({
        ...i,
        putObject: async (...a) => {
          const run = between;
          between = undefined;
          await run?.();
          return (await i.putObject?.(...a)) as never;
        },
      }),
    });
    return {
      r,
      arm: (f: () => Promise<void>) => {
        between = f;
      },
      fired: () => between === undefined,
    };
  }

  it("with ifVersion the loser is 412, its backend value is deleted and the winner's stands", async () => {
    const { r, arm, fired } = racing();
    const v = await sealed(r);
    forget(r);
    let winner = "";
    arm(async () => {
      winner = await sealed(r, "alice", "winner", REF, { ifVersion: v });
    });
    await problem(
      await SEAL(r, "alice", { value: "loser", ifVersion: v }),
      412,
      "precondition-failed",
    );
    assert.ok(fired(), "the other seal landed in between");
    assert.deepEqual(await members(r), { version: winner });
    const loser = puts(r).find((o) => o.value === "loser")?.version as string;
    assert.ok(loser, "the loser's value reached the backend");
    assert.deepEqual([...r.b.kept.keys()], [r.b.key({ path: REF, version: winner })]);
    assert.ok(r.b.ops.some((o) => o.op === "delete" && o.version === loser));
  });

  it("without ifVersion the loser retries and lands", async () => {
    const { r, arm, fired } = racing();
    await sealed(r);
    forget(r);
    arm(async () => void (await sealed(r, "alice", "first")));
    const v = await sealed(r, "alice", "second");
    assert.ok(fired());
    assert.equal(puts(r).length, 3, "two attempts of one seal and one of the other");
    assert.deepEqual(await members(r), { version: v });
    assert.deepEqual([...r.b.kept.keys()], [r.b.key({ path: REF, version: v })]);
  });

  it("three lost races are 409 conflict and leave no backend value", async () => {
    const r = mounted({ objects: losing(3) });
    await problem(await SEAL(r, "alice", { value: VALUE }), 409, "conflict");
    assert.equal(puts(r).length, 3);
    assert.equal(r.b.kept.size, 0);
    assert.equal(await stored(r), undefined);
  });
});

describe("refusals before anything is read (the request table, steps 1 to 10)", () => {
  const good = { value: VALUE };
  type Case = {
    name: string;
    path?: string;
    query?: string;
    as?: string | null;
    headers?: Record<string, string>;
    status: number;
    code: string;
    detail?: string;
  };
  const IF_DETAIL =
    'seal does not accept If-Match or If-None-Match; for a conditional write, send "ifVersion" in the body';
  const KEY_DETAIL =
    'seal does not accept Idempotency-Key; resend without it, with "ifVersion" if needed';
  const ASYNC_DETAIL = "seal does not run as an operation; resend without Prefer: respond-async";
  const query = (q: string, name: string): Case => ({
    name: `the query ${q}`,
    query: q,
    status: 400,
    code: "invalid-input",
    detail: `seal takes no query parameter ${JSON.stringify(name)}`,
  });
  const cases: Case[] = [
    { name: "a path that is no mount", path: "/pets/fido", status: 404, code: "not-found" },
    { name: "a path under the mount", path: "/vault/a/b", status: 404, code: "not-found" },
    query(`value=${VALUE}`, "value"),
    query(`input=${VALUE}`, "input"),
    query("ifVersion=3", "ifVersion"),
    query("b=1&a=2", "b"),
    query("x%20y=1", "x y"),
    query("a%22b=1", 'a"b'),
    {
      name: "If-Match",
      headers: { "if-match": '"x"' },
      status: 400,
      code: "invalid-input",
      detail: IF_DETAIL,
    },
    {
      name: "If-None-Match",
      headers: { "if-none-match": "*" },
      status: 400,
      code: "invalid-input",
      detail: IF_DETAIL,
    },
    {
      name: "Idempotency-Key",
      headers: { "idempotency-key": "k-1" },
      status: 400,
      code: "invalid-input",
      detail: KEY_DETAIL,
    },
    {
      name: "an empty Idempotency-Key",
      headers: { "idempotency-key": "" },
      status: 400,
      code: "invalid-input",
      detail: KEY_DETAIL,
    },
    {
      name: "Prefer: respond-async",
      headers: { prefer: "respond-async" },
      status: 400,
      code: "invalid-input",
      detail: ASYNC_DETAIL,
    },
    {
      name: "respond-async among preferences",
      headers: { prefer: "wait=5, Respond-Async" },
      status: 400,
      code: "invalid-input",
      detail: ASYNC_DETAIL,
    },
    { name: "an anonymous caller", as: null, status: 401, code: "unauthorized" },
    {
      name: "a delegated token",
      as: DELEGATED,
      status: 403,
      code: "delegation-bound",
      detail: "a delegated token may not write a secret value",
    },
    {
      name: "a path outside the write scope",
      headers: { "restact-write-scope": scopeOf("/pets") },
      status: 403,
      code: "forbidden",
      detail: SCOPE403,
    },
    // The order between two faults is the table's order.
    {
      name: "off the mount with every other fault",
      path: "/pets/fido",
      query: "a=1",
      as: null,
      headers: { "idempotency-key": "k" },
      status: 404,
      code: "not-found",
    },
    { ...query("a=1", "a"), name: "a query from an anonymous caller", as: null },
    {
      name: "If-Match beside Idempotency-Key",
      headers: { "if-match": "*", "idempotency-key": "k" },
      status: 400,
      code: "invalid-input",
      detail: IF_DETAIL,
    },
    {
      name: "Idempotency-Key beside respond-async",
      headers: { "idempotency-key": "k", prefer: "respond-async" },
      status: 400,
      code: "invalid-input",
      detail: KEY_DETAIL,
    },
    {
      name: "a delegated token outside the write scope",
      as: DELEGATED,
      headers: { "restact-write-scope": scopeOf("/pets") },
      status: 403,
      code: "delegation-bound",
    },
  ];

  for (const c of cases) {
    const url = `${c.path ?? REF}:seal${c.query === undefined ? "" : `?${c.query}`}`;
    it(`${c.name}: ${c.status} ${c.code}, with the body unread and nothing touched`, async () => {
      const r = mounted();
      const u = unread();
      r.spy.calls.length = 0;
      const res = await raw(r, url, c.as === undefined ? "alice" : c.as, c.headers ?? {}, u.body);
      const body = await problem(res, c.status, c.code, c.detail);
      assert.ok(!JSON.stringify(body).includes(VALUE), "no detail echoes a value");
      assert.equal(u.read(), false, "the body was not read");
      await untouched(r, c.path ?? REF);
    });

    it(`${c.name}: an existing reference is left as it was`, async () => {
      const r = mounted();
      await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
      r.spy.calls.length = 0;
      const res = await send(r, "POST", url, c.as === undefined ? "alice" : c.as, good, c.headers);
      await problem(res, c.status, c.code);
      await untouched(r, REF, { label: "keep" });
    });
  }

  it("control: the probe fires for a seal the server does read", async () => {
    const r = mounted();
    const u = unread();
    await raw(r, `${REF}:seal`, "alice", {}, u.body);
    assert.equal(u.read(), true, "a seal on a mount path reads its body");
  });

  it("control: the same headers without the fault seal the value", async () => {
    const r = mounted();
    await sealed(r);
    const res = await SEAL(r, "alice", good, REF, {
      prefer: "wait=5",
      "restact-write-scope": scopeOf("/vault"),
    });
    assert.equal(res.status, 200, await res.clone().text());
  });

  it("cuts a long parameter name", async () => {
    const r = mounted();
    const res = await send(r, "POST", `${REF}:seal?${"a".repeat(200)}=1`, "alice", good);
    const body = await problem(res, 400, "invalid-input");
    const detail = String(body.detail);
    assert.ok(detail.startsWith(`seal takes no query parameter "${"a".repeat(63)}`), detail);
    assert.ok(!detail.includes("a".repeat(65)), detail);
  });

  describe("methods", () => {
    for (const [method, path] of [
      ["GET", REF],
      ["HEAD", REF],
      ["PUT", REF],
      ["PATCH", REF],
      ["DELETE", REF],
      ["QUERY", REF],
      ["GET", `${REF}:seal?input=%7B`],
    ] as const) {
      const url = path.includes(":seal") ? path : `${path}:seal`;
      it(`${method} ${url.slice(REF.length)} on a mount path is 405 with Allow: POST, OPTIONS`, async () => {
        const r = mounted();
        r.spy.calls.length = 0;
        const res = await r.call(method, url, { as: "alice" });
        assert.equal(res.status, 405);
        assert.equal(res.headers.get("allow"), "POST, OPTIONS");
        if (method !== "HEAD") await problem(res, 405, "method-not-allowed");
        await untouched(r);
      });
    }

    it("OPTIONS is 204 with Allow: POST, OPTIONS, for an anonymous caller too", async () => {
      const r = mounted();
      for (const as of ["alice", null]) {
        const res = await r.call("OPTIONS", `${REF}:seal`, { as });
        assert.equal(res.status, 204);
        assert.equal(res.headers.get("allow"), "POST, OPTIONS");
      }
      await untouched(r);
    });

    it("over a read-only object store: OPTIONS allows OPTIONS alone and POST is 405", async () => {
      const r = mounted({ objects: readOnly });
      const options = await r.call("OPTIONS", `${REF}:seal`, { as: "alice" });
      assert.equal(options.status, 204);
      assert.equal(options.headers.get("allow"), "OPTIONS");
      r.spy.calls.length = 0;
      const u = unread();
      const res = await raw(r, `${REF}:seal`, "alice", {}, u.body);
      await problem(res, 405, "method-not-allowed");
      assert.equal(res.headers.get("allow"), "OPTIONS");
      assert.equal(u.read(), false);
      assert.deepEqual(r.b.ops, []);
    });

    for (const method of ["GET", "OPTIONS", "PUT", "DELETE", "PATCH"]) {
      it(`${method} off the mount is 404`, async () => {
        const r = mounted();
        await problem(await r.call(method, "/pets/fido:seal", { as: "alice" }), 404, "not-found");
      });
    }
  });
});

describe("refusals of the body (steps 11 to 15)", () => {
  const SHAPE = "the body must be one JSON object with no member name repeated";
  const REQUIRED = '"value" is required and must be a string';
  const IFV = '"ifVersion" must be a string';
  const ONLY = 'the body takes only "value" and "ifVersion"';
  const cases: [string, unknown, string][] = [
    ["not UTF-8", new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), SHAPE],
    ["empty", "", SHAPE],
    ["not JSON", "not json", SHAPE],
    ["cut off", `{"value":"${VALUE}`, SHAPE],
    ["an array", [VALUE], SHAPE],
    ["a string", JSON.stringify(VALUE), SHAPE],
    ["null", "null", SHAPE],
    ["value twice", `{"value":"a","value":"${VALUE}"}`, SHAPE],
    ["another member twice", `{"value":"a","x":1,"x":2}`, SHAPE],
    ["no members", {}, REQUIRED],
    ["a number value", { value: 1 }, REQUIRED],
    ["a null value", { value: null }, REQUIRED],
    ["an array value", { value: [VALUE] }, REQUIRED],
    ["a misspelt value", { Value: VALUE }, REQUIRED],
    ["a secret under another name", { secret: VALUE }, REQUIRED],
    ["a number ifVersion", { value: VALUE, ifVersion: 3 }, IFV],
    ["a null ifVersion", { value: VALUE, ifVersion: null }, IFV],
    ["a label", { value: VALUE, label: "db" }, ONLY],
    ["a version", { value: VALUE, version: "mine" }, ONLY],
    ["a $policy", { value: VALUE, $policy: {} }, ONLY],
    ["a secret as a member name", { value: "a", [VALUE]: 1 }, ONLY],
  ];
  for (const [name, body, detail] of cases) {
    for (const existing of [false, true]) {
      it(`a body that is ${name}, at a ${existing ? "present" : "free"} path: 400, nothing touched`, async () => {
        const r = mounted();
        if (existing) await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
        r.spy.calls.length = 0;
        const res = await r.call("POST", `${REF}:seal`, {
          as: "alice",
          body:
            body instanceof Uint8Array || typeof body === "string" ? body : JSON.stringify(body),
        });
        const p = await problem(res, 400, "invalid-input", detail);
        assert.ok(!JSON.stringify(p).includes(VALUE));
        await untouched(r, REF, existing ? { label: "keep" } : undefined);
      });
    }
  }

  it("a body over maxObjectBytes is 413 payload-too-large, nothing touched", async () => {
    const r = mounted({ maxObjectBytes: 64 });
    r.spy.calls.length = 0;
    const res = await SEAL(r, "alice", { value: "v".repeat(100) });
    const p = await problem(res, 413, "payload-too-large");
    assert.equal(p.detail, undefined);
    await untouched(r);
  });
});

describe("authority", () => {
  it("an anonymous caller on a server with no authentication may seal", async () => {
    const r = mounted({ configured: false });
    const res = await SEAL(r, null, { value: VALUE });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(puts(r).length, 1);
  });

  it("a grantee who may write may seal, with read or without", async () => {
    for (const read of [["owner", "sub:bob"], ["owner"]]) {
      const r = mounted();
      await seed(r.inner, REF, {
        policy: { read, write: ["owner", "sub:bob"], delete: ["owner"] },
        members: { label: "db" },
      });
      await sealed(r, "bob");
    }
  });

  it("a delegated token is refused where the same subject's own token is not", async () => {
    const r = mounted();
    await problem(await SEAL(r, DELEGATED, { value: VALUE }), 403, "delegation-bound");
    await sealed(r, "alice");
  });

  it("the ancestor-creation guard is 409 and nothing is forwarded", async () => {
    const r = mounted();
    await seed(r.inner, `${REF}/x`, {});
    await problem(await SEAL(r, "bob", { value: VALUE }), 409, "ancestor-claim");
    assert.deepEqual(r.b.ops, []);
    assert.equal(await stored(r), undefined);
  });
});

describe("the idempotency ledger", () => {
  it("records nothing for a seal, keyed or not", async () => {
    const rec = recordingLedger();
    const r = mounted({ idempotency: { ledger: rec.ledger } });
    await problem(
      await SEAL(r, "alice", { value: VALUE }, REF, { "idempotency-key": "k-1" }),
      400,
      "invalid-input",
    );
    await sealed(r);
    assert.deepEqual(rec.claims, [], "no claim");
    assert.deepEqual(rec.accepts, []);
    assert.deepEqual(rec.releases, []);
    // the control: a keyed call of an ordinary verb is claimed
    await put(r, "pets/rex:v");
    const res = await r.call("POST", "/pets/rex:v", {
      as: "alice",
      body: "{}",
      headers: { "idempotency-key": "k-2" },
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(rec.claims.length, 1, "the ledger is live");
  });

  it("a seal runs no verb and writes no log line", async (t: TestContext) => {
    const logs = captureLogs(t);
    const lines: unknown[] = [];
    const r = mounted({ log: (e) => void lines.push(e) });
    await sealed(r);
    assert.equal(r.stub.calls.length, 0);
    assert.deepEqual(lines, []);
    assert.ok(!logs.join("\n").includes(VALUE));
  });
});
