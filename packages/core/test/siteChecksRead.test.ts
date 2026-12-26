// ADR 0049 section 7: the one read a `prepare` hook gets. It uses the original caller's permissions on one stored record,
// and a read that fails decides the outcome before the guest runs.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { memorySecrets } from "../src/secrets.ts";
import { act, composeRig, fn } from "./compose.helpers.ts";
import { seed, snapshot } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, noUnhandled, until } from "./deadline.helpers.ts";
import { verbProblem } from "./invoke.helpers.ts";
import {
  at,
  atRoute,
  CHECK_FAILED,
  PLAN,
  refusedResult,
  type SitePrepareCall,
  type SiteResult,
} from "./siteChecks.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
type Ref = Parameters<SitePrepareCall["read"]>[0];
const CATALOG: Ref = { path: "lineup", member: "games", owner: "admin" };
const GAMES = ["ada", "bel"];
const READABLE = { read: ["public"], write: ["owner"] };

// An object store that records the paths `getObject` is asked for, and can hang or fail for one of them.
function watched() {
  const w = {
    reads: [] as string[],
    broken: "",
    hung: "",
    slow: "",
    wrap(inner: ObjectStore): ObjectStore {
      return new Proxy(inner, {
        get(t, k) {
          const v = Reflect.get(t, k, t);
          if (typeof v !== "function") return v;
          if (k !== "getObject") return v.bind(t);
          return (path: string, ...rest: unknown[]) => {
            w.reads.push(path);
            if (path === w.broken) throw new Error("store down");
            if (path === w.hung) return new Promise(() => {});
            const read = () => v.apply(t, [path, ...rest]);
            if (path !== w.slow) return read();
            return new Promise((r) => setImmediate(() => r(read())));
          };
        },
      });
    },
  };
  return w;
}

type Over = NonNullable<Parameters<typeof composeRig>[0]>;
// PLAN under a hook that runs `hook`, with a readable catalog at /lineup.
async function world(hook: (call: SitePrepareCall) => unknown, over: Over = {}, query = "") {
  const store = watched();
  const calls: SitePrepareCall[] = [];
  const prepare = (call: SitePrepareCall) => {
    calls.push(call);
    return hook(call);
  };
  const r = composeRig({ ...over, objects: store.wrap, siteChecks: [at(PLAN, prepare)] });
  await seed(r.inner, "/lineup", { owner: "admin", members: { games: GAMES }, policy: READABLE });
  await fn(r, PLAN, [["out", '["ada"]']], [], `exec=public${query}`);
  store.reads.length = 0;
  return { r, store, calls };
}
type World = Awaited<ReturnType<typeof world>>;
const get = (w: World, as = "alice", headers: Record<string, string> = {}) =>
  w.r.call("GET", `/${PLAN}`, { as, headers });
const reads = (w: World, path: string) => w.store.reads.filter((p) => p === path).length;

// Reads `ref` and lets a rejection out. `got` holds what it was given.
function reader(ref: () => unknown = () => CATALOG) {
  const got: unknown[] = [];
  const hook = async (call: SitePrepareCall) => {
    const value = await call.read(ref() as Ref);
    got.push(value);
    return { accept: () => true };
  };
  return { hook, got };
}

describe("the scoped read", () => {
  it("R1: a member the caller may read reaches the hook, with one store read", async () => {
    const { hook, got } = reader();
    const w = await world(hook);
    const res = await get(w);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(got, [GAMES]);
    assert.equal(reads(w, "/lineup"), 1);
  });

  type Case = {
    label: string;
    ref?: Partial<Ref>;
    record?: Partial<Omit<Stored, "version">> | null;
    over?: Over;
  };
  const games = { owner: "admin", members: { games: GAMES }, policy: READABLE };
  const empty = { owner: "admin", members: { n: 1 }, policy: READABLE };
  const declared = (more: Record<string, unknown>) => ({
    dataProperties: [{ pattern: "club", name: "games", ...more }],
  });
  // Each case reads /club/list, or what `ref` names, below an ancestor that holds a readable list.
  const CASES: Case[] = [
    { label: "the object is missing", record: null },
    { label: "the object is unreadable", record: { ...games, policy: { read: ["owner"] } } },
    { label: "the object has another owner", record: { ...games, owner: "mallory" } },
    { label: "the member is missing", record: empty },
    {
      label: "the member is denied by its declaration",
      record: games,
      over: {
        dataProperties: [{ pattern: "club/list", name: "games", acl: { read: ["role:x"] } }],
      },
    },
    {
      label: "the member is denied by the less specific of two declarations",
      record: games,
      over: {
        dataProperties: [
          { pattern: "club/list", name: "games" },
          { pattern: "club/{id}", name: "games", acl: { read: ["role:x"] } },
        ],
      },
    },
    { label: "the member is inherited", record: empty, over: declared({ inherit: true }) },
    {
      label: "the member is a default",
      record: empty,
      over: declared({ inherit: true, default: GAMES }),
    },
    {
      label: "the member is shared",
      record: games,
      over: { dataProperties: [{ pattern: "club/list", name: "games", scope: "shared" }] },
    },
    {
      label: "the path is under a secrets mount",
      ref: { path: "vault/list" },
      record: games,
      over: { secrets: { mounts: ["vault/{id}"], backend: memorySecrets() } },
    },
    {
      label: "the path is below a secrets mount",
      ref: { path: "vault/list/deeper" },
      record: games,
      over: { secrets: { mounts: ["vault/{id}"], backend: memorySecrets() } },
    },
  ];

  async function refusal(c: Case) {
    let ref: Ref = { ...CATALOG, path: "club/list", ...c.ref };
    const { hook, got } = reader(() => ref);
    const w = await world(hook, c.over);
    await seed(w.r.inner, "/club", games);
    if (c.record !== null) await seed(w.r.inner, `/${ref.path}`, c.record);
    w.store.reads.length = 0;
    const res = await get(w);
    await refusedResult(res.clone(), ":plan", "ada");
    assert.equal(w.calls.length, 1, "the hook ran");
    assert.deepEqual(got, [], "the read rejected");
    assert.equal(w.r.stub.calls.length, 0, "the guest did not run");
    const ancestor = ref.path === "club/list" ? "/club" : "/vault";
    assert.equal(reads(w, ancestor), 0, "no ancestor is read");
    const { instance: _, ...body } = (await res.json()) as Record<string, unknown>;
    ref = CATALOG;
    assert.equal((await get(w)).status, 200, "control: the same rig reads a good list");
    assert.deepEqual(got, [GAMES]);
    return JSON.stringify(body);
  }

  for (const c of CASES) {
    it(`R2: ${c.label}: 422 before the guest, and no ancestor is read`, async () => {
      await refusal(c);
    });
  }

  it("R2: every failed read gives one and the same body", async () => {
    const bodies = new Set<string>();
    for (const c of CASES) bodies.add(await refusal(c));
    assert.equal(bodies.size, 1, [...bodies].join("\n"));
  });

  const hidden = { ...CATALOG, path: "club/list" };
  for (const [label, attempt] of [
    ["catches the rejection", (c: SitePrepareCall) => c.read(hidden).catch(() => {})],
    [
      "never awaits the read",
      (c: SitePrepareCall) => {
        void c.read(hidden);
      },
    ],
  ] as const) {
    it(`R3: a hook that ${label} is still 422`, async (t) => {
      const unhandled = noUnhandled(t);
      for (const slow of [false, true]) {
        const w = await world(async (c) => {
          await attempt(c);
          return { accept: () => true };
        });
        await seed(w.r.inner, "/club/list", { ...games, policy: { read: ["owner"] } });
        if (slow) w.store.slow = "/club/list";
        await refusedResult(await get(w), ":plan", "ada");
        assert.equal(reads(w, "/club/list"), 1);
        assert.equal(w.r.stub.calls.length, 0);
      }
      await unhandled.check();
    });
  }

  for (const [label, arm] of [
    [
      "the store throws",
      async (w: World) => {
        w.store.broken = "/lineup";
      },
    ],
    [
      "the stored policy cannot be parsed",
      async (w: World) => {
        const rec = await w.r.inner.getObject("/lineup");
        assert.ok(rec);
        const policy = { read: 5 } as never;
        assert.ok(await w.r.inner.putObject?.("/lineup", { ...rec, policy }, rec.version));
      },
    ],
  ] as const) {
    it(`R4: ${label}: 503 with Retry-After, whether or not the hook catches it`, async () => {
      for (const caught of [false, true]) {
        const w = await world(async (c) => {
          const read = c.read(CATALOG);
          await (caught ? read.catch(() => {}) : read);
          return { accept: () => true };
        });
        await arm(w);
        const res = await get(w);
        await verbProblem(res.clone(), 503, "unavailable", ":plan");
        assert.ok(res.headers.get("retry-after"));
        assert.equal(reads(w, "/lineup"), 1);
        assert.equal(w.r.stub.calls.length, 0);
      }
    });
  }

  for (const [label, ref] of [
    ["no owner", { path: "lineup", member: "games" }],
    ["a $owner member", { path: "lineup", member: "$owner", owner: "admin" }],
    ["a path with ..", { path: "club/../lineup", member: "games", owner: "admin" }],
  ] as const) {
    it(`R5: ${label} rejects without a store read, and 500 when the hook lets it out`, async (t) => {
      t.mock.method(console, "error", () => {});
      const { hook, got } = reader(() => ref);
      const w = await world(hook);
      await verbProblem(await get(w), 500, "internal", ":plan");
      assert.equal(w.calls.length, 1);
      assert.deepEqual(got, []);
      assert.deepEqual(
        w.store.reads.filter((p) => p.includes("lineup")),
        [],
      );
      assert.equal(w.r.stub.calls.length, 0);
    });
  }

  it("R5: a second read rejects and reads nothing", async (t) => {
    t.mock.method(console, "error", () => {});
    let first: unknown;
    const w = await world(async (c) => {
      first = await c.read(CATALOG);
      await c.read(CATALOG);
      return { accept: () => true };
    });
    await verbProblem(await get(w), 500, "internal", ":plan");
    assert.deepEqual(first, GAMES, "control: the first read succeeded");
    assert.equal(reads(w, "/lineup"), 1);
    assert.equal(w.r.stub.calls.length, 0);
  });

  // A misuse decides the outcome as a failed read does, so a fallback cannot stand in for the rule's data.
  const FALLBACK = ["ada"];
  const own = (sub: string | null): Ref => ({ ...CATALOG, path: `lists/${sub}` });
  // `eve` reads her own list well or badly by the case; `alice` has a list and `bob` has none.
  const MISUSES: {
    label: string;
    subs: string[];
    attempt: (c: SitePrepareCall, drop: (r: Promise<unknown>) => Promise<unknown>) => unknown;
  }[] = [
    {
      label: "a malformed path from the caller's subject",
      subs: ["a:b", "a//b"],
      attempt: (c, drop) => drop(c.read(own(c.caller.sub))),
    },
    {
      label: "a missing owner",
      subs: ["eve"],
      attempt: (c, drop) => {
        if (c.caller.sub !== "eve") return drop(c.read(own(c.caller.sub)));
        const { owner: _, ...ref } = own("alice");
        return drop(c.read(ref as Ref));
      },
    },
    {
      label: "an argument that throws when it is read",
      subs: ["eve"],
      attempt: (c, drop) => {
        if (c.caller.sub !== "eve") return drop(c.read(own(c.caller.sub)));
        const ref = {
          ...CATALOG,
          get path(): string {
            throw new Error("no path");
          },
        };
        try {
          return drop(c.read(ref));
        } catch {
          return FALLBACK;
        }
      },
    },
    {
      label: "a second read",
      subs: ["eve"],
      attempt: async (c, drop) => {
        const eve = c.caller.sub === "eve";
        await drop(c.read(own(eve ? "alice" : c.caller.sub)));
        if (eve) await drop(c.read(CATALOG));
      },
    },
  ];
  const WAYS = [
    ["caught", (r: Promise<unknown>) => r.catch(() => FALLBACK)],
    [
      "never awaited",
      async (r: Promise<unknown>) => {
        void r;
        return FALLBACK;
      },
    ],
  ] as const;

  for (const m of MISUSES) {
    for (const [way, drop] of WAYS) {
      for (const sub of m.subs) {
        it(`R5: ${m.label} (${sub}), ${way}, is 500 before the guest`, async (t) => {
          const log = t.mock.method(console, "error", () => {});
          const unhandled = noUnhandled(t);
          const w = await world(async (c) => {
            await m.attempt(c, drop);
            return { accept: () => true };
          });
          await seed(w.r.inner, "/lists/alice", {
            owner: "admin",
            members: { games: GAMES },
            policy: READABLE,
          });
          const res = await get(w, JSON.stringify({ sub }));
          const b = await verbProblem(res, 500, "internal", ":plan");
          assert.equal(b.detail, CHECK_FAILED);
          assert.equal(log.mock.callCount(), 1);
          assert.equal(w.calls.length, 1, "the hook ran");
          assert.equal(w.r.stub.calls.length, 0, "the guest did not run");
          const good = await get(w);
          assert.equal(good.status, 200, `control: ${await good.clone().text()}`);
          await refusedResult(await get(w, "bob"), ":plan", "ada");
          assert.equal(log.mock.callCount(), 1, "a missing list is no failed hook");
          await unhandled.check();
        });
      }
    }
  }

  it("R5: a failed read followed by a caught second read stays 422", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    let second = false;
    const w = await world(async (c) => {
      await c.read(own("bob")).catch(() => {});
      await c.read(CATALOG).catch(() => {
        second = true;
      });
      return { accept: () => true };
    });
    await refusedResult(await get(w), ":plan", "ada");
    assert.ok(second, "the second read rejected");
    assert.equal(log.mock.callCount(), 0);
    assert.equal(w.r.stub.calls.length, 0);
  });

  it("R5: a read from the predicate, or after the call, rejects and reads nothing", async () => {
    let late: Promise<unknown> | undefined;
    let call: SitePrepareCall | undefined;
    const w = await world((c) => {
      call = c;
      return {
        accept: () => {
          late = c.read(CATALOG);
          late.catch(() => {});
          return true;
        },
      };
    });
    await get(w);
    assert.ok(late, "the predicate read");
    await assert.rejects(late);
    await assert.rejects(async () => call?.read(CATALOG));
    assert.equal(reads(w, "/lineup"), 0);
  });
});

describe("the principal a preparation is handed", () => {
  it("is a copy: a claim the hook adds reaches nothing after it", async () => {
    const seen: boolean[] = [];
    let added = false;
    const prepare = (c: SitePrepareCall) => {
      (c.caller.claims as Map<string, string>).set("added", "1");
      added = c.caller.claims.has("added");
      return { accept: () => true };
    };
    const check = (result: SiteResult) => {
      seen.push(result.caller.claims.has("added"));
      return true;
    };
    const r = composeRig({ siteChecks: [at(PLAN, prepare), atRoute(PLAN, check)] });
    await fn(r, PLAN, [["out", '["ada"]']]);
    const res = await r.call("GET", `/${PLAN}`, { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(added, "control: the hook's own copy took the claim");
    assert.deepEqual(seen, [false]);
  });
});

describe("a preparation's signal", () => {
  it("is aborted when the verb's limit passes", async (t) => {
    let signal: AbortSignal | undefined;
    const w = await world(
      (c) => {
        signal = c.signal;
        return new Promise(() => {});
      },
      {},
      "&wall_ms=1000",
    );
    const c = clock(t);
    const res = get(w);
    await until(() => signal !== undefined, "the hook");
    assert.equal(signal?.aborted, false);
    await c.advance(1000);
    await verbProblem(await answeredAfter(res), 504, "timeout", ":plan");
    assert.equal(signal?.aborted, true);
  });
});

describe("a read that hangs (R6)", () => {
  async function hanging(t: TestContext) {
    const { hook } = reader();
    const w = await world(hook, {}, "&wall_ms=1000");
    await act(w.r, "club:run", [["call", PLAN, { remaining: 300 }]], [PLAN], "wall_ms=5000");
    w.store.hung = "/lineup";
    w.store.reads.length = 0;
    return { w, c: clock(t) };
  }
  const started = (w: World) => until(() => reads(w, "/lineup") === 1, "the read");

  it("past the verb's limit is 504 at the limit", async (t) => {
    const { w, c } = await hanging(t);
    const res = get(w);
    await started(w);
    await c.advance(1000);
    await verbProblem(await answeredAfter(res), 504, "timeout", ":plan");
    assert.equal(w.r.stub.calls.length, 0);
  });

  it("past what the parent has left is 504 then", async (t) => {
    const { w, c } = await hanging(t);
    const res = w.r.call("POST", "/club:run", { as: "alice", body: "x" });
    await started(w);
    await c.advance(300);
    assert.equal((await answeredAfter(res)).status, 504);
    assert.equal(w.r.stub.calls.length, 1, "the parent ran and the function did not");
  });
});

describe("whose permissions the read uses (R7)", () => {
  // bob calls a parent that runs as alice, its owner, which calls PLAN.
  async function lent(read: string[], roles: string[] = []) {
    const { hook, got } = reader();
    const w = await world(hook, { runsAsOwner: true, objectBinding: "implicit" });
    const rec = await w.r.inner.getObject("/lineup");
    assert.ok(rec);
    assert.ok(await w.r.inner.putObject?.("/lineup", { ...rec, policy: { read } }, rec.version));
    await act(w.r, "club:run", [["call", PLAN]], [PLAN], "runs_as=owner&exec=public");
    const res = await w.r.call("POST", "/club:run", { as: { sub: "bob", roles }, body: "x" });
    return { res, got, w };
  }

  it("the caller may read and the owner may not: accepted", async () => {
    const { res, got } = await lent(["sub:bob"]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(got, [GAMES]);
  });

  it("the owner may read and the caller may not: 422", async () => {
    const { res, got, w } = await lent(["sub:alice"]);
    await verbProblem(res, 422, "result-refused", ":run");
    assert.deepEqual(got, []);
    assert.equal(w.calls.length, 1, "the hook ran");
    assert.equal(w.r.stub.calls.length, 1, "the parent ran and the function did not");
  });

  it("a role grant of the caller is accepted", async () => {
    const { res, got } = await lent(["role:member"], ["member"]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(got, [GAMES]);
  });
});

describe("a live catalog with a two-hour limit (R8)", () => {
  type Game = { id: string; minutes: number };
  const rows = (v: unknown): Game[] | null => {
    if (!Array.isArray(v)) return null;
    const ok = v.every((g) => typeof g?.id === "string" && Number.isInteger(g?.minutes));
    return ok && new Set(v.map((g) => g.id)).size === v.length
      ? v.map(({ id, minutes }) => ({ id, minutes }))
      : null;
  };
  const evening = async ({ read }: SitePrepareCall) => {
    const games = rows(await read(CATALOG));
    if (games === null) return null;
    const minutes = new Map(games.map((g) => [g.id, g.minutes]));
    return {
      input: games,
      accept: (ids: unknown) =>
        Array.isArray(ids) &&
        ids.every((id) => minutes.has(id)) &&
        ids.reduce((sum: number, id) => sum + (minutes.get(id) as number), 0) <= 120,
    };
  };

  it("follows the saved durations, not the guest's copy, and the reader's access", async () => {
    const w = await world(evening);
    const save = async (second: number, read = ["public"]) => {
      const rec = await w.r.inner.getObject("/lineup");
      assert.ok(rec);
      const members = {
        games: [
          { id: "ada", minutes: 45 },
          { id: "bel", minutes: second },
        ],
      };
      assert.ok(
        await w.r.inner.putObject?.("/lineup", { ...rec, members, policy: { read } }, rec.version),
      );
    };
    // Picks both games. With `cheat` it first shortens every game in the input it was handed.
    let cheat = false;
    w.r.stub.handler = (c) => {
      const given = JSON.parse(dec(c.input)) as Game[];
      if (cheat) {
        for (const g of given) g.minutes = 1;
        c.input.set(enc(JSON.stringify(given).padEnd(c.input.length).slice(0, c.input.length)));
      }
      return { ok: true, value: enc(JSON.stringify(given.map((g) => g.id))) };
    };

    await save(75);
    const res = await get(w);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), '["ada","bel"]');
    const tag = res.headers.get("etag") ?? "";
    const same = await snapshot(await get(w, "alice", { "if-none-match": tag }));
    assert.equal(same.status, 304, "control: the tag matches while nothing changed");

    await save(76);
    await refusedResult(await get(w), ":plan", "ada");
    cheat = true;
    await refusedResult(await get(w), ":plan", "ada");
    cheat = false;

    await save(75, ["owner"]);
    const n = w.r.stub.calls.length;
    await refusedResult(await get(w, "alice", { "if-none-match": tag }), ":plan", "ada");
    assert.equal(w.r.stub.calls.length, n, "the guest did not run");
  });
});
