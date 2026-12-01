// ADR 0031 section 6: a read that fails while a row is built (a stored policy that does not parse, an ancestor read under
// an inherit declaration, a shared record, a pending key's ancestor) is a page with no rows and the frame's 503, 504 past
// the deadline, as get-at on the same object, whatever the verb does after. On a stub runner and on the shipped one.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore, until } from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import {
  keepEvidence,
  type Obj,
  type ORig,
  run,
  tracedPool,
  tracedRunner,
} from "./object.helpers.ts";
import {
  answer,
  ask,
  EMPTY,
  FULL,
  HOSTS,
  type Host,
  json,
  mk,
  OWN,
  type Page,
  POOL,
  PUB,
  seed,
} from "./objectQuery.helpers.ts";

keepEvidence();

type Sc = {
  name: string;
  decls?: unknown[];
  setup(s: ObjectStore): Promise<void>;
  // The record whose read fails once the verb arms the store; none when the stored policy itself is the fault.
  fail?: string;
  // Routes deployed beforehand, and the route the verb runs on.
  deploy?: string[];
  route?: string;
  who: string;
  prefix: string;
  // A step before the query: a pending write.
  pre?: (o: Obj) => unknown;
  // The get-at that fails the same way, so the failure is shown to be real.
  probe: [string, string];
  full?: boolean;
  // A readable object's name the control query must return.
  rows?: string[];
};

const ANCESTOR: Sc = {
  name: "an ancestor read under an inherit declaration",
  decls: [{ pattern: "ws", name: "color", inherit: true }],
  async setup(s) {
    await seed(s, "/ws", { owner: "alice", policy: PUB, members: { color: "red" } });
    await seed(s, "/ws/a", { owner: "carol", policy: PUB, members: { n: 1 } });
    await seed(s, "/ws/b", { owner: "carol", policy: PUB, members: { n: 2 } });
  },
  fail: "/ws",
  who: "bob",
  prefix: "ws/",
  probe: ["ws/a", "color"],
  rows: ["ws/a", "ws/b"],
};
const SHARED: Sc = {
  name: "a shared record read",
  decls: [{ pattern: "sh/a", name: "count", scope: "shared" }],
  async setup(s) {
    await seed(s, "/sh/a", { owner: "alice", policy: PUB, members: { n: 1 } });
    await seed(s, "/sh/b", { owner: "alice", policy: PUB, members: { n: 2 } });
    await seed(s, "/@shared/sh/a", { owner: null, members: { count: 7 } });
  },
  fail: "/@shared/sh/a",
  who: "bob",
  prefix: "sh/",
  probe: ["sh/a", "count"],
  rows: ["sh/a", "sh/b"],
};
const POLICY: Sc = {
  name: "a stored policy that does not parse",
  async setup(s) {
    await seed(s, "/rf/a", { owner: "alice", policy: { read: [42] }, members: { n: 1 } });
    await seed(s, "/rf/b", { owner: "alice", policy: PUB, members: { n: 2 } });
  },
  who: "bob",
  prefix: "rf/",
  probe: ["rf/a", "n"],
};
// /x/new is stored nowhere: the frame's buffered write alone makes it a candidate, and its inherited colour reads /x.
// /x/old is unreadable to alice, so it reads no ancestor and the pending key is the read that fails.
const PENDING: Sc = {
  name: "a pending key's ancestor read",
  decls: [{ pattern: "x", name: "color", inherit: true }],
  async setup(s) {
    await seed(s, "/x", { owner: "alice", policy: PUB, members: { color: "red" } });
    await seed(s, "/x/old", { owner: "carol", policy: OWN, members: { n: 1 } });
  },
  fail: "/x",
  deploy: ["x/{id}:w"],
  route: "x/new:w",
  who: "alice",
  prefix: "x/",
  pre: (o) => o.set?.("n", json("1")),
  probe: ["x/new", "color"],
  full: true,
  rows: ["x/new"],
};

type How = "throws" | "rejects";
const lost = (key: string, flag: { down: boolean }, how: How) => (i: ObjectStore) =>
  ({
    ...i,
    getObject: (k: string, o?: unknown) => {
      if (flag.down && k === key) {
        if (how === "rejects") return Promise.reject(new Error("db down"));
        throw new Error("db down");
      }
      return (i.getObject as (k: string, o?: unknown) => unknown)(k, o);
    },
  }) as ObjectStore;

async function build(h: Host, sc: Sc, flag: { down: boolean }, how: How): Promise<ORig> {
  const r = await mk(h, {
    ...(sc.decls ? { dataProperties: sc.decls } : {}),
    ...(sc.fail ? { objects: lost(sc.fail, flag, how) } : {}),
  });
  await sc.setup(r.inner);
  for (const d of sc.deploy ?? []) await put(r, d);
  return r;
}

const ORDERS = [undefined, "n"] as const;

describe("a failed read while a row is built (ADR 0031 section 6)", () => {
  const CASES: [Sc, How, Host[]][] = [
    [POLICY, "throws", HOSTS],
    [ANCESTOR, "throws", HOSTS],
    [ANCESTOR, "rejects", POOL],
    [SHARED, "throws", HOSTS],
    [SHARED, "rejects", POOL],
    [PENDING, "throws", FULL],
    [PENDING, "rejects", POOL.filter((h) => h.tier === "full")],
  ];
  for (const [sc, how, hosts] of CASES) {
    for (const h of hosts) {
      for (const order of ORDERS) {
        const by = order ? "ordered by n" : "in path order";
        it(`${h.name}: ${sc.name} that ${how} is an empty page and a 503 ${by}, whatever the verb returns`, async () => {
          const flag = { down: false };
          const r = await build(h, sc, flag, how);
          const route = sc.route ?? ":v";
          const verbOf = (arm: boolean, probe: boolean) => async (o: Obj) => {
            await sc.pre?.(o);
            flag.down = arm;
            const out: { page?: Page; threw?: unknown } = {};
            try {
              if (probe) await o.getAt?.(sc.probe[0], sc.probe[1]);
              else
                out.page = await ask(o, {
                  prefix: sc.prefix,
                  ...(order ? { orderBy: order } : {}),
                });
            } catch (e) {
              out.threw = e;
            }
            seen = out;
            return "fine";
          };
          let seen: { page?: Page; threw?: unknown } = {};

          // the failure is real: get-at on the same object ends the frame the same way
          const g = await answer(r, sc.who, verbOf(true, true), route);
          await assertProblem(g, 503, "unavailable");

          // the control: unarmed, the same query gives rows, so the failure is the only difference
          if (sc.rows) {
            const c = await answer(r, sc.who, verbOf(false, false), route);
            assert.equal(c.status, 200, await c.clone().text());
            assert.ok((seen.page?.objects.length ?? 0) > 0, "the unarmed query gives rows");
            for (const p of sc.rows)
              assert.ok(
                seen.page?.objects.some((x) => x.path === p),
                `the control gives ${p}`,
              );
          }

          const res = await answer(r, sc.who, verbOf(true, false), route);
          assert.equal(seen.threw, undefined, "the query did not throw into the verb");
          assert.deepEqual(seen.page, EMPTY, "the verb got no rows and no cursor");
          await assertProblem(res, 503, "unavailable");
        });
      }
    }
  }
});

describe("a row read held past the request deadline (ADR 0022)", () => {
  for (const sc of [ANCESTOR, SHARED, PENDING]) {
    for (const h of POOL.filter((x) => !sc.full || x.tier === "full")) {
      it(`${h.name}: ${sc.name} held past the deadline is 504 with the fixed detail, and the verb got no rows`, async (t) => {
        const c = clock(t);
        const slow = slowStore(t);
        const r = await mk(h, {
          ...(sc.decls ? { dataProperties: sc.decls } : {}),
          objects: slow.objects,
          requestTimeoutMs: MS,
        } as never);
        await sc.setup(r.inner);
        for (const d of sc.deploy ?? []) await put(r, d);
        let mark = -1;
        let seen: { page?: Page; threw?: unknown } | undefined;
        r.use(async (o) => {
          await sc.pre?.(o);
          slow.hold("objects.getObject");
          mark = slow.calls.length;
          const out: { page?: Page; threw?: unknown } = {};
          try {
            out.page = await ask(o, { prefix: sc.prefix });
          } catch (e) {
            out.threw = e;
          }
          seen = out;
          return "done";
        });
        const p = r.call("POST", `/${sc.route ?? ":v"}`, { as: sc.who, body: "x" });
        await until(
          () => mark >= 0 && slow.calls.slice(mark).some((x) => x.method === "getObject"),
          "the row's read",
        );
        await c.advance(MS);
        const body = await assertProblem(await answeredAfter(p), 504, "timeout");
        assert.equal(body.detail, DETAIL);
        assert.equal(seen?.threw, undefined, "the query did not throw into the verb");
        assert.deepEqual(seen?.page, EMPTY);
      });
    }
  }
});

// The shipped QuickJS runner, on the Node pool and in process: the guest's obj.query is the same import.
type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;

function guest(name: string, mkRunner: () => Pool | Runner, hows: How[]) {
  describe(`the shipped runner, ${name}: a failed row read (ADR 0031 section 6)`, () => {
    const SRC = (prefix: string) =>
      verb(
        `let seen; try { seen = JSON.stringify(obj.query({ prefix: '${prefix}', limit: 100 })); } catch (e) { seen = 'caught'; } return seen;`,
      );
    for (const sc of [POLICY, ANCESTOR, SHARED]) {
      for (const how of hows) {
        if (!sc.fail && how === "rejects") continue;
        it(`${sc.name} that ${how} ends 503 though the verb catches, and the next call is answered`, async () => {
          const flag = { down: false };
          const r = rig({
            runner: mkRunner() as never,
            ...(sc.decls ? { dataProperties: sc.decls } : {}),
            ...(sc.fail ? { objects: lost(sc.fail, flag, how) } : {}),
          });
          await sc.setup(r.inner);
          await put(r, "a/b:v", { src: SRC(sc.prefix) });
          const call = () => r.call("POST", "/a/b:v", { as: sc.who, body: "x" });
          if (sc.rows) {
            const ok = await run(r, "a/b:v", sc.who);
            assert.equal(ok.status, 200);
            const page = ok.out as { objects: { path: string }[] };
            assert.deepEqual(
              page.objects.map((x) => x.path),
              sc.rows,
              "the unarmed query gives the rows",
            );
          }
          flag.down = true;
          await verbProblem(await call(), 503, "unavailable");
          flag.down = false;
          if (sc.rows) assert.equal((await run(r, "a/b:v", sc.who)).status, 200);
        });
      }
    }
  });
}

describe("the shipped runner's object query on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  guest("the pool", () => pool, ["throws", "rejects"]);
});

describe("the shipped runner's object query in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await tracedRunner();
  });
  after(() => runner.close());
  guest("in process", () => runner, ["throws"]);
});
