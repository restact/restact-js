// ADR 0030 section 7: GET /secrets.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { kept, LEAK, OWNER_ONLY, type SRig, secretRig, send } from "./secrets.helpers.ts";

type Page = { secrets: Record<string, unknown>[]; nextPageToken?: string };
const list = (r: SRig, q = "", as: string | null = "alice") =>
  send(r, "GET", `/secrets${q}`, as, undefined, {}, true);
const page = async (r: SRig, q = "", as: string | null = "alice"): Promise<Page> => {
  const res = await list(r, q, as);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("cache-control"), "no-store");
  return (await res.json()) as Page;
};
const names = (p: Page) => p.secrets.map((s) => s.name);
const plant = (r: SRig, name: string, owner: string, members: Record<string, unknown> = {}) =>
  seed(r.inner, `/@secrets/${name}`, { owner, policy: OWNER_ONLY, members } as never);

describe("GET /secrets", () => {
  it("lists what the caller may read, by name in code point order, with the members of GET", async () => {
    const r = secretRig();
    const version = await kept(r, "alice", { connectors: ["ws/c"] }, "ws/b");
    for (const n of ["ws/a", "ws/B", "ws-x", "z"]) await plant(r, n, "alice");
    await plant(r, "ws/bobs", "bob");
    await seed(r.inner, "/ws/object", { owner: "alice" });
    const p = await page(r);
    assert.deepEqual(names(p), ["ws-x", "ws/B", "ws/a", "ws/b", "z"]);
    assert.deepEqual(p.secrets[3], { name: "ws/b", version, connectors: ["ws/c"], verifiers: [] });
    assert.equal("nextPageToken" in p, false);
    assert.deepEqual(names(await page(r, "", "bob")), ["ws/bobs"]);
    assert.deepEqual(await page(r, "", "carol"), { secrets: [] });
    assert.deepEqual(await page(r, "", null), { secrets: [] });
  });

  it("HEAD answers the fields without the body", async () => {
    const r = secretRig();
    const res = await send(r, "HEAD", "/secrets", "alice", undefined, {}, true);
    assert.deepEqual([res.status, await res.text()], [200, ""]);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  it("prefix is a subtree, with one leading slash dropped", async () => {
    const r = secretRig();
    for (const n of ["ws", "ws/a", "ws/w1/a", "wsx/a"]) await plant(r, n, "alice");
    for (const q of ["ws/", "%2Fws/"]) {
      assert.deepEqual(names(await page(r, `?prefix=${q}`)), ["ws/a", "ws/w1/a"]);
    }
    for (const q of ["", "/"]) assert.equal(names(await page(r, `?prefix=${q}`)).length, 4);
    assert.deepEqual(names(await page(r, "?prefix=none/")), []);
  });

  it("pages walk every readable secret once, over runs the caller may not read", async () => {
    const r = secretRig();
    const mine: string[] = [];
    for (let i = 0; i < 700; i++) {
      const n = `k/${String(i).padStart(4, "0")}`;
      const own = i % 150 === 0;
      if (own) mine.push(n);
      await plant(r, n, own ? "alice" : "bob");
    }
    const got: unknown[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const p = await page(r, `?pageSize=2${token ? `&pageToken=${token}` : ""}`);
      got.push(...names(p));
      token = p.nextPageToken;
      pages++;
    } while (token);
    assert.deepEqual(got, mine);
    assert.equal(pages, 3, "5 names in pages of 2");
    // The last page has no token although bob's secrets follow, so nothing says that more exist.
    assert.equal("nextPageToken" in (await page(r, "?pageSize=5")), false);
  });

  it("a token is good for its prefix and caller alone, and survives a delete of its name", async () => {
    const r = secretRig();
    for (const n of ["a/1", "a/2", "a/3", "b/1"]) await plant(r, n, "alice");
    const { nextPageToken: t } = await page(r, "?prefix=a/&pageSize=1");
    assert.ok(t);
    for (const [q, as] of [
      [`?pageToken=${t}`, "alice"],
      [`?prefix=b/&pageToken=${t}`, "alice"],
      [`?prefix=a/&pageToken=${t}`, "bob"],
      [`?prefix=a/&pageToken=${t}x`, "alice"],
      ["?pageToken=junk", "alice"],
      ["?pageToken=%00.x", "alice"],
    ] as const) {
      const b = await assertProblem(await list(r, q, as), 400, "invalid-input");
      assert.deepEqual((b.errors as { source: unknown }[])[0]?.source, { parameter: "pageToken" });
    }
    await send(r, "DELETE", "/secrets/a/1", "alice", undefined, {}, true);
    assert.deepEqual(names(await page(r, `?prefix=a/&pageToken=${t}`)), ["a/2", "a/3"]);
  });

  it("another parameter, a repeated one and a bad value are 400 by name", async () => {
    const r = secretRig();
    r.spy.calls.length = 0;
    for (const [q, name] of [
      ["filter=x", "filter"],
      ["readMask=name", "readMask"],
      ["prefix=a/&prefix=b/", "prefix"],
      ["prefix=a", "prefix"],
      ["prefix=a//", "prefix"],
      ["prefix=%2F%2Fa/", "prefix"],
      ["prefix=@secrets/", "prefix"],
      ["pageSize=", "pageSize"],
      ["pageSize=0", "pageSize"],
      ["pageSize=-1", "pageSize"],
      ["pageSize=1.5", "pageSize"],
      ["pageSize=ten", "pageSize"],
    ] as const) {
      const b = await assertProblem(await list(r, `?${q}`), 400, "invalid-input");
      assert.deepEqual((b.errors as { source: unknown }[])[0]?.source, { parameter: name }, q);
    }
    assert.deepEqual(r.spy.calls, []);
    assert.equal((await list(r, "?pageSize=99999999999999999999")).status, 200, "capped");
  });

  it("a store that fails is 503, and says nothing of why", async () => {
    let on = false;
    const r = secretRig({
      objects: (i) => ({
        ...i,
        scan: (...a) => {
          if (on) throw new Error(LEAK);
          return i.scan?.(...a) ?? { items: [], more: false };
        },
      }),
    });
    on = true;
    const res = await list(r);
    assert.ok(!(await res.clone().text()).includes(LEAK));
    await assertProblem(res, 503, "unavailable");
  });
});
