// ADR 0040 section 1: the nativeVerbs option is read once, checked, and frozen. Each refusal is a TypeError that names the
// entry's index and member, so a typo in a host's registration is found at startup.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, type Entry, enc, fn, getv, nrig, text } from "./native.helpers.ts";

const ok = () => enc("ok");
const good = (): Entry => fn("a:x", ok);

// The second entry carries the fault, so a message that names an index names 1 and not a default 0.
function refused(bad: Entry, member: string) {
  assert.throws(
    () => nrig([good(), bad]),
    (e: unknown) => {
      assert.ok(e instanceof TypeError, `a TypeError, got ${String(e)}`);
      assert.match(e.message, /\b1\b/, `names the entry's index: ${e.message}`);
      assert.ok(e.message.includes(member), `names the member ${member}: ${e.message}`);
      return true;
    },
  );
}
const without = (e: Entry, k: string): Entry => {
  const c = { ...e };
  delete c[k];
  return c;
};
const withPolicy = (policy: unknown) => ({ ...fn("b:x", ok), policy }) as Entry;
const calls = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ route: `p${i}/q:go`, kind: "function" }));

describe("nativeVerbs: construction refusals (ADR 0040 section 1)", () => {
  it("an option that is not an array", () => {
    for (const v of [{}, "a:x", 7, null, new Set([good()])]) {
      assert.throws(() => nrig(v), TypeError, `nativeVerbs: ${String(v)}`);
    }
  });

  it("an entry that is not a plain object", () => {
    class Row {
      route = "b:x";
    }
    for (const e of [null, undefined, "b:x", 3, [], new Row(), () => ok()]) {
      refused(e as unknown as Entry, "");
    }
  });

  it("an unknown member, a misspelled handler included", () => {
    refused({ ...fn("b:x", ok), handlr: ok }, "handlr");
    refused({ ...fn("b:x", ok), shadow2: "deny" }, "shadow2");
  });

  describe("route", () => {
    const route = (r: unknown) => ({ ...fn("b:x", ok), route: r }) as Entry;
    it("a route the deploy refuses", () => {
      for (const r of ["b:get", "b:onFoo", "b//c:x", "b:", "noColon", "", 5, "b/{id/c:x", "@a:x"]) {
        refused(route(r), "route");
      }
    });
    it("a path over maxPathBytes", () => {
      refused(route(`${"a".repeat(2000)}:x`), "route");
    });
    it("two entries with one route after normalization", () => {
      refused(fn("a/:x", ok), "route");
      assert.throws(() => nrig([fn("p/:y", ok), fn("p:y", ok)]), TypeError);
    });
  });

  it("a missing or unknown kind", () => {
    refused(without(fn("b:x", ok), "kind"), "kind");
    refused({ ...fn("b:x", ok), kind: "procedure" }, "kind");
    refused({ ...fn("b:x", ok), kind: "Function" }, "kind");
  });

  it("a missing or empty owner", () => {
    refused(without(fn("b:x", ok), "owner"), "owner");
    refused({ ...fn("b:x", ok), owner: "" }, "owner");
    refused({ ...fn("b:x", ok), owner: 7 }, "owner");
  });

  describe("policy", () => {
    it("a missing execute", () => {
      refused(withPolicy({ read: "public" }), "execute");
      refused(withPolicy({}), "execute");
      refused(without(fn("b:x", ok), "policy"), "policy");
    });
    it("a write member: a native verb's code cannot be written", () => {
      refused(withPolicy({ execute: "public", write: ["owner"] }), "write");
    });
    it("an unknown member", () => {
      refused(withPolicy({ execute: "public", admin: "public" }), "policy");
    });
    it("an empty list", () => {
      refused(withPolicy({ execute: [] }), "execute");
      refused(withPolicy({ execute: "public", read: [] }), "read");
    });
    it("an unknown matcher and a readers: matcher", () => {
      refused(withPolicy({ execute: "nobody:x" }), "execute");
      refused(withPolicy({ execute: ["public", "readers:x"] }), "execute");
      refused(withPolicy({ execute: "public", read: "readers:x" }), "read");
    });
  });

  describe("produces and description", () => {
    it("an illegal produces", () => {
      refused({ ...fn("b:x", ok), produces: "not a media type" }, "produces");
      refused({ ...fn("b:x", ok), produces: "text/plain\r\nx-y: z" }, "produces");
    });
    it("an action that produces the UI media type, in any case or with parameters", () => {
      for (const p of [
        "application/vnd.restact.ui+json",
        "Application/VND.restact.UI+json; charset=utf-8",
      ]) {
        refused(act("b:x", ok, { produces: p }), "produces");
      }
    });
    it("a function that produces the UI media type constructs and serves", async () => {
      const r = nrig([fn("v:view", ok, { produces: "application/vnd.restact.ui+json" })]);
      assert.equal((await getv(r, "v:view")).status, 200, "registered, so it answers");
    });
    it("an illegal description", () => {
      refused({ ...fn("b:x", ok), description: 5 }, "description");
      refused({ ...fn("b:x", ok), description: "x".repeat(100_000) }, "description");
    });
  });

  it("a wallMs that is not a positive integer", () => {
    for (const w of [0, 1.5, "100", -5, NaN, Infinity])
      refused({ ...fn("b:x", ok), wallMs: w }, "wallMs");
  });

  describe("calls", () => {
    it("257 entries is refused and 256 constructs", async () => {
      refused({ ...fn("b:x", ok), calls: calls(257) }, "calls");
      const r = nrig([fn("b:x", ok, { calls: calls(256) })]);
      assert.equal(
        (await getv(r, "b:x")).status,
        200,
        "256 entries is within the cap, and it serves",
      );
    });
    it("a route holding {id} or *", () => {
      refused({ ...fn("b:x", ok), calls: [{ route: "p/{id}:go", kind: "function" }] }, "calls");
      refused({ ...fn("b:x", ok), calls: [{ route: "p/*:go", kind: "function" }] }, "calls");
    });
    it("a repeated route", () => {
      const c = { route: "p:go", kind: "function" };
      refused({ ...fn("b:x", ok), calls: [c, { ...c }] }, "calls");
    });
    it("an edge whose kind is absent or unknown", () => {
      refused({ ...fn("b:x", ok), calls: [{ route: "p:go" }] }, "calls");
      refused({ ...fn("b:x", ok), calls: [{ route: "p:go", kind: "query" }] }, "calls");
    });
    it("a function with an action edge", () => {
      refused({ ...fn("b:x", ok), calls: [{ route: "p:go", kind: "action" }] }, "calls");
    });
    it("an action may declare either kind", async () => {
      const r = nrig([
        act("b:x", ok, {
          calls: [
            { route: "p:go", kind: "action" },
            { route: "p:see", kind: "function" },
          ],
        }),
      ]);
      assert.equal((await post1(r)).status, 200);
    });
  });

  it("an unknown shadow", () => {
    for (const s of ["Deny", "none", true, 1]) refused({ ...fn("b:x", ok), shadow: s }, "shadow");
  });

  it("a maxConcurrent outside 1 to 4096 or not an integer", async () => {
    for (const n of [0, -1, 1.5, 4097, "64", NaN])
      refused({ ...fn("b:x", ok), maxConcurrent: n }, "maxConcurrent");
    for (const n of [1, 4096]) {
      const r = nrig([fn("b:x", ok, { maxConcurrent: n })]);
      assert.equal((await getv(r, "b:x")).status, 200, `maxConcurrent ${n} is within the range`);
    }
  });

  it("a handler that is not a function", () => {
    for (const h of [undefined, null, "x", {}, enc("x")])
      refused({ ...fn("b:x", ok), handler: h }, "handler");
  });
});

const post1 = (r: ReturnType<typeof nrig>) => r.call("POST", "/b:x", { as: "alice", body: "x" });

describe("nativeVerbs: what construction accepts", () => {
  it("a root-scope route and one that begins with {id} construct under strict binding", async () => {
    const r = nrig([fn(":search", ok), fn("{id}:x", ok)], { objectBinding: "strict" });
    assert.equal((await getv(r, ":search")).status, 200);
    assert.equal((await getv(r, "anything:x")).status, 200);
  });

  it("an empty list changes nothing", async () => {
    const r = nrig([]);
    assert.equal((await getv(r, "a:x")).status, 404);
  });

  it("a getter that answers differently on a second read does not change the registered verb", async () => {
    let reads = 0;
    const entry = fn("a:first", () => enc("first"));
    Object.defineProperty(entry, "route", {
      get: () => (reads++ === 0 ? "a:first" : "a:second"),
      enumerable: true,
    });
    Object.defineProperty(entry, "handler", {
      get: () => {
        const n = reads++;
        return () => enc(n < 50 ? "read-early" : "read-late");
      },
      enumerable: true,
    });
    const r = nrig([entry]);
    assert.equal(
      (await getv(r, "a:first")).status,
      200,
      "the route read first is the one registered",
    );
    assert.equal((await getv(r, "a:second")).status, 404, "a later read answers nothing");
    // Reads after construction must not exist: calling twice must not move the handler either.
    const before = reads;
    await getv(r, "a:first");
    assert.equal(reads, before, "the core reads no member after construction");
  });

  it("a Proxy entry is read once into a frozen copy", async () => {
    let gets = 0;
    const target = fn("a:p", () => enc("p"));
    const proxy = new Proxy(target, {
      get(t, k, rcv) {
        if (k === "owner") gets++;
        return Reflect.get(t, k, rcv);
      },
    });
    const r = nrig([proxy]);
    const first = gets;
    assert.equal(text(new Uint8Array(await (await getv(r, "a:p")).arrayBuffer())), "p");
    assert.equal(gets, first, "no read of the Proxy after construction");
    assert.ok(first <= 1, "each member is read once");
  });

  it("the registry is frozen: mutating the host's array or entry afterwards registers nothing", async () => {
    const list = [fn("a:x", ok)];
    const r = nrig(list);
    list.push(fn("a:y", ok));
    (list[0] as Entry).route = "a:z";
    assert.equal((await getv(r, "a:y")).status, 404);
    assert.equal((await getv(r, "a:z")).status, 404);
    assert.equal((await getv(r, "a:x")).status, 200);
  });
});
