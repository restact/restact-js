// ADR 0049 section 13: an action's output is judged before the commit, on the uploaded and the native path. A refused,
// failed or late answer discards what the frame still holds.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_INPUT } from "../src/invoke.ts";
import { acc, accRig, ask } from "./accessor.helpers.ts";
import { calls } from "./compose.helpers.ts";
import { rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, until } from "./deadline.helpers.ts";
import { assertProblem, DISCOVERY } from "./helpers.ts";
import { KEY } from "./identity.helpers.ts";
import { putRaw, who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { enc, act as nativeAct } from "./native.helpers.ts";
import { json, text } from "./object.helpers.ts";
import {
  at,
  CHECK_FAILED,
  type Deploy,
  hanging,
  imports,
  logged,
  MARKER,
  mcpCall,
  post,
  preparer,
  put,
  RESULT_REFUSED,
  type Rigged,
  type RigOver,
  refusedResult,
  type SiteResult,
  SKIP,
  siteRig,
  under,
  type Verb,
  watch,
} from "./siteChecks.helpers.ts";

const H = "a/b:h";
const WORD = "heron";
const OPEN = { read: ["public"], write: ["public"] };
const noMarker = ({ strings }: SiteResult) => !strings?.some((s) => s.includes(MARKER));
const dec = (b: unknown) => new TextDecoder().decode(b as Uint8Array);
const answer = (word: string) => ({ body: JSON.stringify(word) });
// No `skip`: every kind the scope can reach is judged.
const all = (scope: string, check: unknown) => under(scope, check, []);
const site = (check: unknown, over: RigOver = {}) =>
  siteRig({ ...over, siteChecks: [all("a", check)] });
const action = (r: Rigged, route: string, verb: Verb, o: Deploy = {}) =>
  put(r, route, verb, { ...o, http: false });
const members = async (r: Pick<Rigged, "inner">, path: string) =>
  (await r.inner.getObject(path))?.members;
// What a caller sees of an answer, without the header fields a covered route adds.
const sent = async (res: Response) => ({
  status: res.status,
  type: res.headers.get("content-type"),
  body: await res.text(),
});
const isPrivate = (res: Response) =>
  assert.match(res.headers.get("cache-control") ?? "", /\bprivate\b/);

// One action that makes each kind of write. The frame holds the two on its own path and the rest land as made.
const SHARED = "/@shared/a/b";
const PATHS = ["/a/b", SHARED, "/x/y", "/x/w", "/x/z", "/kid"];
const COUNT = [{ pattern: "a/b", name: "count", scope: "shared", acl: OPEN }];
const writesAll =
  (word: () => string): Verb =>
  async (c) => {
    const { object, compose } = imports(c);
    await object.set("k", text("own"));
    await object.set("count", json("1"));
    await object.setAt("/x/y", "k", text("at"));
    await object.setAtIf("/x/w", "k", text("new"), text("old"));
    await object.removeAt("/x/z", "gone");
    await compose.invoke("kid:h", new Uint8Array(), { remainingMs: c.opts.deadlineMs as number });
    return answer(word());
  };
const WRITTEN = {
  "/a/b": { k: "own" },
  [SHARED]: { count: 1 },
  "/x/y": { k: "at" },
  "/x/w": { k: "new" },
  "/x/z": {},
  "/kid": { k: "child" },
};
// What a refusal leaves: nothing the frame held, and everything that had already landed.
const HELD_BACK = { ...WRITTEN, "/a/b": {}, [SHARED]: undefined };
const store = async (r: Rigged) =>
  Object.fromEntries(await Promise.all(PATHS.map(async (p) => [p, await members(r, p)])));

async function writer(check: unknown, word = WORD, over: RigOver = {}) {
  const r = site(check, { dataProperties: COUNT, ...over });
  const seeds = { "/a/b": {}, "/x/y": {}, "/x/w": { k: "old" }, "/x/z": { gone: 1 }, "/kid": {} };
  for (const [path, m] of Object.entries(seeds)) {
    await seed(r.inner, path, { owner: "alice", policy: OPEN, members: m });
  }
  await action(r, "kid:h", async (c) => {
    await imports(c).object.set("k", text("child"));
    return answer("kid");
  });
  await action(
    r,
    H,
    writesAll(() => word),
    { query: calls("kid:h") },
  );
  return r;
}

const NATIVE = "club/rules:save";
async function nativeWorld(check: unknown, word = WORD) {
  const host = { saves: 0 };
  const r = rig({
    ...(check === undefined ? {} : { siteChecks: [all("/", check)] }),
    nativeVerbs: [
      nativeAct(NATIVE, async (c: { objects: { set(n: string, v: unknown): Promise<void> } }) => {
        await c.objects.set("n", 2);
        host.saves++;
        return enc(JSON.stringify(word));
      }),
    ],
  });
  await seed(r.inner, "/club/rules", {
    members: { n: 1 },
    policy: { read: ["owner"], write: ["owner"] },
  });
  return Object.assign(r, { host });
}

describe("an accepted action (A1)", () => {
  it("uploaded: the bytes of an unchecked server, private, judged once as an action", async () => {
    const s = watch(noMarker);
    const r = site(s.check);
    const plain = siteRig();
    for (const x of [r, plain]) await action(x, H, () => answer(WORD));
    const res = await post(r);
    isPrivate(res);
    const want = await sent(await post(plain));
    assert.equal(want.status, 200);
    assert.deepEqual(await sent(res), want);
    assert.deepEqual(
      s.seen.map((x) => [x.kind, x.route, x.mediaType, dec(x.bytes), x.value]),
      [["action", H, "application/json", JSON.stringify(WORD), WORD]],
    );
    const [one] = s.seen as [(typeof s.seen)[number]];
    assert.ok(!("status" in one) && !("headers" in one) && !("code" in one), "no other member");
  });

  it("native: the same", async () => {
    const s = watch(noMarker);
    const r = await nativeWorld(s.check);
    const plain = await nativeWorld(undefined);
    const res = await post(r, NATIVE);
    isPrivate(res);
    const want = await sent(await post(plain, NATIVE));
    assert.equal(want.status, 200);
    assert.deepEqual(await sent(res), want);
    assert.deepEqual(
      s.seen.map((x) => [x.kind, x.route]),
      [["action", NATIVE]],
    );
  });
});

describe("a refused action (A2)", () => {
  it("control: accepted, every write lands", async () => {
    const s = watch(noMarker);
    const r = await writer(s.check);
    const res = await post(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await store(r), WRITTEN);
    assert.equal(s.seen.length, 1);
  });

  it("refused: its own object and the shared property are unchanged, the rest is written", async () => {
    const s = watch(noMarker);
    const r = await writer(s.check, MARKER);
    await refusedResult(await post(r), ":h");
    assert.deepEqual(await store(r), HELD_BACK);
    assert.equal(s.seen.length, 1);
  });
});

describe("a check that fails or is late (A3)", () => {
  it("throws: 500, and the same store as a refusal", async (t) => {
    logged(t);
    const r = await writer(() => {
      throw new Error("model down");
    });
    const body = await assertProblem(await post(r), 500, "internal");
    assert.equal(body.detail, CHECK_FAILED);
    assert.deepEqual(await store(r), HELD_BACK);
  });

  it("hangs: 504, and the same store", async (t) => {
    logged(t);
    const h = hanging();
    const r = await writer(h.check);
    const c = clock(t);
    const res = post(r);
    await until(() => h.calls.length === 1, "the check");
    await c.advance(2000);
    await assertProblem(await answeredAfter(res), 504, "timeout");
    assert.deepEqual(await store(r), HELD_BACK);
  });
});

describe("a native action (A4)", () => {
  it("control: accepted, the object and the host's variable change", async () => {
    const r = await nativeWorld(noMarker);
    assert.equal((await post(r, NATIVE)).status, 200);
    assert.deepEqual(await members(r, "/club/rules"), { n: 2 });
    assert.equal(r.host.saves, 1);
  });

  it("refused: the object is unchanged, the host's variable is not", async () => {
    const r = await nativeWorld(noMarker, MARKER);
    await refusedResult(await post(r, NATIVE), ":save");
    assert.deepEqual(await members(r, "/club/rules"), { n: 1 });
    assert.equal(r.host.saves, 1);
  });
});

describe("an action that returns no bytes (A5, Q11)", () => {
  const cases: [string, string | null, string][] = [
    ["declared JSON", "application/json", "application/json"],
    ["declared text/plain", "text/plain", "text/plain"],
    ["with no produces", null, "application/json"],
  ];
  for (const [label, produces, type] of cases) {
    it(`${label}: judged with no value, 200 and the write is there`, async () => {
      const s = watch();
      const r = site(s.check);
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
      await action(
        r,
        H,
        async (c) => {
          await imports(c).object.set("k", text("own"));
          return { body: "" };
        },
        { produces },
      );
      const res = await post(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "");
      assert.deepEqual(await members(r, "/a/b"), { k: "own" });
      assert.equal(s.seen.length, 1, "judged");
      const [one] = s.seen as [(typeof s.seen)[number]];
      assert.equal(one.kind, "action");
      assert.ok(one.mediaType.startsWith(type), one.mediaType);
      assert.ok(!("value" in one), "no value");
      assert.deepEqual(one.strings, []);
    });
  }
});

describe("what an action may not answer (A6)", () => {
  async function returning(body: string | Uint8Array, check: unknown, o: Deploy = {}) {
    // the time is long, so a slow machine cannot turn the answer into a 504
    const r = site(check, { siteCheckTimeMs: 30_000 });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await action(
      r,
      H,
      async (c) => {
        await imports(c).object.set("k", text("own"));
        return { body };
      },
      o,
    );
    return r;
  }

  for (const body of [`["${MARKER}",`, `{"a":1,"a":"${MARKER}"}`]) {
    it(`JSON that is not one strict value is refused without a check: ${body}`, async () => {
      const s = watch();
      const r = await returning(body, s.check);
      await refusedResult(await post(r), ":h");
      assert.equal(s.seen.length, 0);
      assert.deepEqual(await members(r, "/a/b"), {});
    });
  }

  for (const over of [0, 1]) {
    it(`a body of 12 MiB plus ${over} byte`, async () => {
      let asked = 0;
      const check = () => {
        asked++;
        return true;
      };
      const body = new Uint8Array(MAX_INPUT + over).fill(97);
      const r = await returning(body, check, { produces: "text/plain" });
      const res = await post(r);
      if (over) await assertProblem(res, 500, "internal");
      else assert.equal((await res.arrayBuffer()).byteLength, MAX_INPUT);
      assert.equal(asked, over ? 0 : 1);
      assert.deepEqual(await members(r, "/a/b"), over ? {} : { k: "own" });
    });
  }
});

describe("an Idempotency-Key (A7)", () => {
  const keyed = (r: Rigged) => post(r, H, { "idempotency-key": "k-1" });
  async function keyedRig(check: unknown, led = recordingLedger()) {
    // the time is long, so a slow machine cannot turn a held check into a 504
    const r = site(check, { idempotency: { ledger: led.ledger }, siteCheckTimeMs: 30_000 });
    await action(r, H, () => answer(WORD));
    return Object.assign(r, { led });
  }

  it("a refusal releases the claim; the accepted answer is then replayed unjudged", async () => {
    const rule = { allow: false };
    const s = watch(() => rule.allow);
    const r = await keyedRig(s.check);
    await refusedResult(await keyed(r), ":h", WORD);
    assert.equal(r.led.releases.length, 1);
    assert.equal(r.led.accepts.length, 0);
    rule.allow = true;
    const second = await keyed(r);
    assert.equal(second.status, 200, await second.clone().text());
    const third = await keyed(r);
    assert.equal(third.status, 200);
    assert.equal(await third.text(), await second.text());
    assert.equal(r.runs.length, 2, "the repeat did not run");
    assert.equal(s.seen.length, 2, "the replay is not judged");
  });

  it("a second request while the check is pending is 409", async () => {
    const h = hanging();
    const r = await keyedRig(h.check);
    const first = keyed(r);
    await until(() => h.calls.length === 1, "the check");
    await assertProblem(await answeredAfter(keyed(r)), 409, "request-in-flight");
    h.calls[0]?.(true);
    assert.equal((await answeredAfter(first)).status, 200);
    assert.equal(r.runs.length, 1);
  });

  it("a core with a stricter rule replays the answer the ledger holds", async () => {
    const led = recordingLedger();
    const lax = await keyedRig(() => true, led);
    const first = await keyed(lax);
    assert.equal(first.status, 200, await first.clone().text());
    const s = watch(() => false);
    const strict = await keyedRig(s.check, led);
    const replay = await keyed(strict);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal(await replay.text(), await first.text());
    assert.equal(strict.runs.length, 0);
    assert.equal(s.seen.length, 0);
    await refusedResult(await post(strict), ":h", WORD);
  });
});

describe("a parent of a refused child action (A8)", () => {
  async function family(passes: boolean) {
    const word = { now: WORD };
    const s = watch(noMarker);
    const r = siteRig({ siteChecks: [all("/", s.check)] });
    for (const path of ["/a/b", "/kid"]) {
      await seed(r.inner, path, { owner: "alice", policy: OPEN, members: {} });
    }
    await action(r, "kid:h", async (c) => {
      await imports(c).object.set("k", text("child"));
      return answer(word.now);
    });
    await action(
      r,
      H,
      async (c) => {
        await imports(c).object.set("k", text("parent"));
        try {
          const call = { remainingMs: c.opts.deadlineMs as number };
          return { body: dec(await imports(c).compose.invoke("kid:h", new Uint8Array(), call)) };
        } catch (e) {
          const { code, message } = e as { code: string; message: string };
          return passes ? { raise: { code, message, minted: true } } : answer(code);
        }
      },
      { query: calls("kid:h") },
    );
    const written = async () => [await members(r, "/a/b"), await members(r, "/kid")];
    return { r, s, word, written };
  }

  for (const passes of [false, true]) {
    it(`control (${passes ? "passes on" : "catches"}): an accepted child writes, and so does its parent`, async () => {
      const f = await family(passes);
      const res = await post(f.r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.json(), WORD);
      assert.deepEqual(await f.written(), [{ k: "parent" }, { k: "child" }]);
    });
  }

  it("catches it: the parent's answer is judged and its write commits, the child's is gone", async () => {
    const f = await family(false);
    f.word.now = MARKER;
    const res = await post(f.r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.json(), "result-refused");
    assert.deepEqual(await f.written(), [{ k: "parent" }, {}]);
    assert.deepEqual(
      f.s.seen.map((x) => [x.kind, x.route]),
      [
        ["action", "kid:h"],
        ["action", H],
      ],
    );
  });

  it("passes it on: 422 result-refused and neither writes", async () => {
    const f = await family(true);
    f.word.now = MARKER;
    await refusedResult(await post(f.r), ":h");
    assert.deepEqual(await f.written(), [{}, {}]);
  });
});

describe("another writer while the check is pending (A9)", () => {
  // Only the first judged answer is held, so the other writer's own action goes through. The time is long, so a slow
  // machine cannot turn the held one into a 504.
  function firstHeld() {
    const h = hanging();
    let n = 0;
    return { h, check: () => (n++ === 0 ? h.check() : true) };
  }

  it("on the object: both writes are in it", async () => {
    const { h, check } = firstHeld();
    const r = site(check, { siteCheckTimeMs: 30_000 });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await action(r, H, async (c) => {
      await imports(c).object.set("mine", text("one"));
      return answer(WORD);
    });
    const res = post(r);
    await until(() => h.calls.length === 1, "the check");
    assert.deepEqual(await members(r, "/a/b"), {}, "held until the verdict");
    const now = await r.inner.getObject("/a/b");
    assert.ok(now);
    const next = { ...now, members: { theirs: "two" } };
    assert.ok(await r.inner.putObject?.("/a/b", next, now.version));
    h.calls[0]?.(true);
    assert.equal((await answeredAfter(res)).status, 200);
    assert.deepEqual(await members(r, "/a/b"), { theirs: "two", mine: "one" });
  });

  it("on a shared property: 409 conflict", async () => {
    const { h, check } = firstHeld();
    const r = site(check, { dataProperties: COUNT, siteCheckTimeMs: 30_000 });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    const counting =
      (n: string): Verb =>
      async (c) => {
        await imports(c).object.set("count", json(n));
        return answer(WORD);
      };
    await action(r, H, counting("1"));
    await action(r, "a/b:other", counting("5"));
    const res = post(r);
    await until(() => h.calls.length === 1, "the check");
    assert.equal((await answeredAfter(post(r, "a/b:other"))).status, 200);
    h.calls[0]?.(true);
    await assertProblem(await answeredAfter(res), 409, "conflict");
    assert.deepEqual(await members(r, SHARED), { count: 5 });
  });
});

describe("an action taken by accessor (A10)", () => {
  for (const [word, status] of [
    [WORD, 200],
    [MARKER, 422],
  ] as const) {
    it(`PUT answering ${word} is ${status}`, async () => {
      const s = watch(noMarker);
      const r = accRig({ siteChecks: [all("/", s.check)] } as Parameters<typeof accRig>[0]);
      await seed(r.inner, "/pets/fido", { members: { n: 1 }, policy: { read: ["public"] } });
      await acc(r, "pets/fido:update");
      r.behave["pets/fido:update"] = async (o) => {
        await o.set?.("n", json("2"));
        return JSON.stringify(word);
      };
      const res = await ask(r, "PUT", "/pets/fido", { body: { n: 9 } });
      assert.equal(res.status, status, await res.clone().text());
      if (status === 422) {
        const body = await assertProblem(res, 422, "result-refused");
        assert.equal(body.detail, RESULT_REFUSED);
        assert.equal(body.restact_verb, undefined, "the request named an object, not a verb");
        assert.ok(!JSON.stringify(body).includes(MARKER));
      }
      assert.equal(r.ran.length, 1, "the accessor ran");
      assert.deepEqual(await members(r, "/pets/fido"), { n: status === 200 ? 2 : 1 });
      assert.deepEqual(
        s.seen.map((x) => [x.kind, x.route]),
        [["action", "pets/fido:update"]],
      );
    });
  }
});

describe("the other doors to an action that runs as its owner (A11)", () => {
  async function owned() {
    const s = watch(noMarker);
    const r = siteRig({
      runsAsOwner: true,
      identity: { pairwiseKey: KEY },
      mcp: true,
      siteChecks: [all("a", s.check)],
    });
    // Only alice may write /x/y, so a write there shows the frame ran as her.
    await seed(r.inner, "/x/y", { owner: "alice", policy: { write: ["owner"] }, members: {} });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await putRaw(r, H, {
      declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" },
      codeBy: "alice",
      codeFullAuthority: true,
      policy: { execute: ["public"] },
      src: H,
    });
    r.verbs.set(H, async (c) => {
      await imports(c).object.set("k", text("own"));
      await imports(c).object.setAt("/x/y", "k", text("as alice"));
      return answer(MARKER);
    });
    const ran = async () => {
      assert.deepEqual(await members(r, "/x/y"), { k: "as alice" }, "it ran as the owner");
      assert.deepEqual(await members(r, "/a/b"), {});
      assert.deepEqual(
        s.seen.map((x) => [x.kind, x.caller.sub]),
        [["action", "bob"]],
      );
    };
    return { r, ran };
  }

  it("over HTTP", async () => {
    const { r, ran } = await owned();
    await refusedResult(await r.call("POST", `/${H}`, { as: "bob", body: "x" }), ":h");
    await ran();
  });

  it("call_action is an error with the code", async () => {
    const { r, ran } = await owned();
    const out = await mcpCall(r, "call_action", { route: H }, "bob");
    assert.equal(out.result.isError, true, out.sent);
    assert.equal(out.result.structuredContent?.restact_code, "result-refused");
    assert.ok(!out.sent.includes(MARKER), out.sent);
    await ran();
  });

  it("core.invoke is { ok: false, status: 422 }", async () => {
    const { r, ran } = await owned();
    const out = await r.core.invoke(H, new Uint8Array(), { principal: who("bob") });
    assert.deepEqual(!out.ok && [out.status, out.code], [422, "result-refused"]);
    assert.ok(!JSON.stringify(out).includes(MARKER), JSON.stringify(out));
    await ran();
  });
});

describe("an HTTP action stays a response", () => {
  async function httpAction(skip: string[]) {
    const s = watch(() => false);
    const r = siteRig({ siteChecks: [under("a", s.check, skip)] });
    await put(r, H, answer(MARKER));
    return { r, s };
  }

  for (const skip of [[], ["actions"]]) {
    it(`judged once as a response where skip is ${JSON.stringify(skip)}`, async () => {
      const { r, s } = await httpAction(skip);
      await refusedResult(await post(r), ":h");
      assert.deepEqual(
        s.seen.map((x) => x.kind),
        ["response"],
      );
    });
  }

  it("is not judged again as an action where responses are skipped", async () => {
    const { r, s } = await httpAction(["responses"]);
    const res = await post(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(s.seen.length, 0);
  });
});

describe('a check that skips "actions"', () => {
  it("leaves the answer unjudged", async () => {
    const s = watch(() => false);
    const r = siteRig({ siteChecks: [under("a", s.check, ["actions"])] });
    const plain = siteRig();
    for (const x of [r, plain]) await action(x, H, () => answer(MARKER));
    assert.equal((await snapshot(await post(r))).body, JSON.stringify(MARKER));
    assert.equal(s.seen.length, 0);
    assert.equal((await post(plain)).status, 200);
  });
});

describe("a prepare route", () => {
  it("still refuses an action before it runs", async () => {
    const p = preparer();
    const r = siteRig({ siteChecks: [at(H, p.prepare)] });
    await action(r, H, () => answer(WORD));
    await refusedResult(await post(r), ":h", WORD);
    assert.equal(r.runs.length, 0);
    assert.equal(p.calls.length, 0);
  });
});

describe("kinds this server does not serve (A13)", () => {
  it("has no listing and no event stream: serving either needs a site check first", async () => {
    const r = siteRig({ mcp: true, siteChecks: [under("/", () => true, SKIP)] });
    const out = await mcpCall(r, "list_objects", {});
    assert.equal(out.result.structuredContent?.status, 501, out.sent);
    const res = await r.core.fetch(new Request(`http://localhost${DISCOVERY}`), {}, DISCOVERY);
    const { service } = (await res.json()) as { service: { features: string[] } };
    assert.ok(service.features.includes("mcp-facet"), "the list being searched is the real one");
    assert.deepEqual(
      service.features.filter((f) => /event|stream|sse|subscri|listen/i.test(f)),
      [],
    );
  });
});
