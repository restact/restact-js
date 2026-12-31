// ADR 0031 section 6: a store that fails during the scan is a page with no rows and a 503 (a deadline, 504), the scan
// gets the request's abort signal, and the core does not trust the order the store returns.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore } from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  answer,
  as,
  ask,
  bulk,
  EMPTY,
  HOSTS,
  type Host,
  mk,
  num,
  OWN,
  type Page,
  POOL,
  seed,
} from "./objectQuery.helpers.ts";

const PUB = { read: ["public"] };

async function unavailable(res: Response) {
  const body = await assertProblem(res, 503, "unavailable");
  assert.equal(body.restact_verb, ":v");
}

describe("a store failure during the scan (ADR 0031 section 6)", () => {
  const BREAKS: [string, (i: ObjectStore) => ObjectStore, Host[]][] = [
    [
      "throws",
      (i) => ({
        ...i,
        scan: () => {
          throw new Error("db down");
        },
      }),
      HOSTS,
    ],
    ["rejects", (i) => ({ ...i, scan: () => Promise.reject(new Error("db down")) }), POOL],
  ];
  for (const [how, wrap, hosts] of BREAKS) {
    for (const h of hosts) {
      it(`${h.name}: a scan that ${how} is a page with no rows and a 503, whatever the verb returns`, async () => {
        const r = await mk(h, { objects: wrap });
        await seed(r.inner, "/f/a", { owner: "alice", policy: PUB, members: { n: 1 } });
        let seen: Page | undefined;
        const res = await answer(r, "bob", async (o) => {
          seen = await ask(o, { prefix: "f/" });
          return "fine";
        });
        assert.deepEqual(seen, EMPTY, "the verb got no rows and no cursor");
        await unavailable(res);
        assert.ok(r.spy.calls.includes("scan"), "the scan was called (the intercept fired)");
      });
    }
  }
});

describe("a store that returns what a scan may not (ADR 0031 section 6)", () => {
  type Item = { path: string; object: Stored };
  type Page_ = { items: Item[]; more: boolean };
  const lying =
    (
      f: (p: Page_, call: number, args: [string, string | undefined]) => Page_,
      ignoreAfter = false,
    ) =>
    (i: ObjectStore): ObjectStore => {
      let call = 0;
      return {
        ...i,
        scan: (prefix, after, limit, o) => {
          const real = i.scan?.(prefix, ignoreAfter ? undefined : after, limit, o) as Page_;
          return f(real, call++, [prefix, after]);
        },
      };
    };
  const CASES: [string, (i: ObjectStore) => ObjectStore, boolean][] = [
    [
      "an item outside the prefix",
      lying((p) => ({
        ...p,
        items: [...p.items, { path: "/qa/x", object: p.items[0]?.object as Stored }],
      })),
      false,
    ],
    ["items out of order", lying((p) => ({ ...p, items: [...p.items].reverse() })), false],
    ["an item twice", lying((p) => ({ ...p, items: [...p.items, ...p.items.slice(0, 1)] })), false],
    ["a page that repeats keys the call has passed", lying((p) => p, true), true],
  ];
  for (const h of HOSTS) {
    for (const [name, wrap, many] of CASES) {
      it(`${h.name}: ${name} is a 503`, async () => {
        const r = await mk(h, { objects: wrap });
        if (many) {
          // 300 unreadable objects then a readable one: the core must read a second page
          await bulk(
            r.inner,
            300,
            (i) => `/q/a${num(i, 3)}`,
            () => ({ policy: OWN }),
          );
          await seed(r.inner, "/q/z", { owner: "alice", policy: PUB, members: { n: 1 } });
        } else {
          for (const p of ["a", "b", "c"])
            await seed(r.inner, `/q/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
        }
        const res = await answer(r, "bob", (o) => ask(o, { prefix: "q/" }));
        await unavailable(res);
        assert.ok(r.spy.calls.includes("scan"), "the scan was called (the intercept fired)");
      });
    }
  }
});

describe("the request's deadline and abort signal (ADR 0022, #240)", () => {
  for (const h of POOL) {
    it(`${h.name}: a scan held past the deadline is a 504 with the fixed detail`, async (t) => {
      const c = clock(t);
      const slow = slowStore(t);
      const r = await mk(h, { objects: slow.objects, requestTimeoutMs: MS } as never);
      await seed(r.inner, "/f/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      slow.calls.length = 0;
      r.use(async (o) => {
        await ask(o, { prefix: "f/" });
        return "done";
      });
      slow.hold("objects.scan");
      const p = r.call("POST", "/:v", { as: "bob", body: "x" });
      await slow.reached("objects.scan");
      await c.advance(MS);
      const body = await assertProblem(await answeredAfter(p), 504, "timeout");
      assert.equal(body.detail, DETAIL);
    });

    it(`${h.name}: every scan gets the request's abort signal`, async (t) => {
      const slow = slowStore(t);
      const r = await mk(h, { objects: slow.objects });
      await bulk(
        r.inner,
        300,
        (i) => `/f/a${num(i, 3)}`,
        () => ({ policy: OWN }),
      );
      await seed(r.inner, "/f/z", { owner: "alice", policy: PUB, members: { n: 1 } });
      slow.calls.length = 0;
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "f/" }));
      assert.equal(page.objects.length, 1);
      const scans = slow.calls.filter((x) => x.method === "scan");
      assert.ok(scans.length >= 2, "the scan paged (the intercept fired)");
      for (const s of scans)
        assert.ok(s.signal instanceof AbortSignal, "the scan carried a signal");
    });
  }
});
