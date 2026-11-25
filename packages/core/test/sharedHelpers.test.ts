import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listedTo } from "../src/frame.ts";
import { withheld } from "../src/grants.ts";
import type { Principal, VerbHeader } from "../src/index.ts";
import { bestHead } from "../src/path.ts";
import { ANON } from "./helpers.ts";

const head = (pattern: string, name: string, extra: Partial<VerbHeader> = {}): VerbHeader => ({
  pattern,
  name,
  declarations: { kind: "action" },
  owner: "alice",
  version: "v1",
  ...extra,
});
const who = (sub: string | null): Principal => ({ ...ANON, sub });

// The resolution suites cover bestHead end to end.
describe("bestHead", () => {
  it("picks the deepest matching pattern, a root definition last", () => {
    const heads = [head("", "x"), head("a", "x"), head("a/{id}", "x")];
    assert.equal(bestHead(heads, "a/b", "x")?.pattern, "a/{id}");
    assert.equal(bestHead(heads, "a", "x")?.pattern, "a");
    assert.equal(bestHead(heads, "z", "x")?.pattern, "");
  });

  it("prefers the literal over {id} on a tie, whatever the list order", () => {
    assert.equal(bestHead([head("a/{id}", "x"), head("a/b", "x")], "a/b", "x")?.pattern, "a/b");
    assert.equal(bestHead([head("a/b", "x"), head("a/{id}", "x")], "a/b", "x")?.pattern, "a/b");
  });

  it("ignores other names and returns undefined when nothing matches", () => {
    assert.equal(bestHead([head("a", "y")], "a", "x"), undefined);
    assert.equal(bestHead([head("a/b", "x")], "a", "x"), undefined);
  });
});

describe("bestHead on a long path", () => {
  it("looks at a bounded number of headers, whatever the path's length", () => {
    const heads = [head("", "x"), head("a", "x"), head("a/{id}", "x"), head("a/b/c", "y")];
    let seen = 0;
    const counted = Object.assign([...heads], {
      [Symbol.iterator]: function* () {
        for (let i = 0; i < heads.length; i++) {
          seen++;
          yield heads[i] as VerbHeader;
        }
      },
    });
    const path = Array.from({ length: 100_000 }, () => "a").join("/");
    assert.equal(bestHead(counted, path, "x")?.pattern, "a/{id}");
    // one pass for the depth, then at most one per level from the deepest pattern (2) down to 0
    assert.ok(seen <= heads.length * 4, `${seen} headers looked at`);
  });

  it("splits a long path only as deep as the deepest pattern", (t) => {
    const heads = [head("a/{id}", "x")];
    let parts = 0;
    const split = String.prototype.split;
    t.mock.method(
      String.prototype,
      "split",
      function (this: string, ...a: Parameters<typeof split>) {
        const r = split.apply(this, a);
        parts += r.length;
        return r;
      },
    );
    const path = Array.from({ length: 100_000 }, () => "a").join("/");
    assert.equal(bestHead(heads, path, "x")?.pattern, "a/{id}");
    t.mock.restoreAll();
    assert.ok(parts <= 20, `${parts} segments split`);
  });
});

describe("listedTo", () => {
  const priv = { read: ["sub:carol"], execute: ["sub:carol"] };

  it("lists to the owner whatever the policy says", () => {
    assert.equal(listedTo(head("p", "x", { policy: priv }), who("alice"), []), true);
  });

  it("lists to a caller the policy admits for read or for execute, and to no one else", () => {
    assert.equal(listedTo(head("p", "x", { policy: priv }), who("bob"), []), false);
    const read = { ...priv, read: ["public"] };
    const exec = { ...priv, execute: ["public"] };
    assert.equal(listedTo(head("p", "x", { policy: read }), who("bob"), []), true);
    assert.equal(listedTo(head("p", "x", { policy: exec }), who("bob"), []), true);
    assert.equal(listedTo(head("p", "x"), who(null), []), true, "default policy is public");
  });

  it("omits a verb whose stored policy does not parse, even for its owner", () => {
    const bad = head("p", "x", { policy: { read: 7 } as never });
    assert.equal(listedTo(bad, who("alice"), []), false);
  });

  it("lists an HTTP verb only where verb-http-handler is advertised", () => {
    const h = head("p", "x", { declarations: { httpVerb: {} } });
    assert.equal(listedTo(h, who("alice"), ["verb-http-handler"]), true);
    assert.equal(listedTo(h, who("alice"), []), false);
  });
});

// The predicate lives in grants.ts (ADR 0025 section 3); frame.ts's objectWithheld was only a wrapper for it.
const objectWithheld = (r: Parameters<typeof withheld>[0]) => withheld(r, "object");
describe("objectWithheld", () => {
  const rec = (grants: unknown) => ({ declarations: grants === undefined ? {} : { grants } });

  it("grants the object when no grants are stored or grants holds no object member", () => {
    assert.equal(objectWithheld(rec(undefined)), false);
    assert.equal(objectWithheld(rec({})), false);
    assert.equal(objectWithheld(rec({ compose: "deny" })), false);
  });

  it("withholds on any stored grants.object", () => {
    assert.equal(objectWithheld(rec({ object: "deny" })), true);
    assert.equal(objectWithheld(rec({ object: null })), true);
  });

  it("withholds when grants is not an object", () => {
    for (const g of ["x", 1, true, null, ["object"]]) {
      assert.equal(objectWithheld(rec(g)), true, JSON.stringify(g));
    }
  });
});
