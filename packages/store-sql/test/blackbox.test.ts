// A real core over sqliteStore on a file: what a host serves, and what a restarted host serves from the same file.
// The store is not adapter code, so the core is driven through core.fetch, as the core's own black-box tests do; the
// Hono and Express adapters add no store behaviour and this package has no dependency on either.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { type Core, createCore, type Principal } from "@restact/core";
import type { StoreOptions } from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";

const BASE = "/restact";
const ETAG_KEY = "k".repeat(32);
const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const SRC = "export default () => 'woof'";

let dir: string;
let file: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "restact-blackbox-"));
  file = join(dir, "store.db");
});
after(() => rm(dir, { recursive: true, force: true }));

// A core over a fresh connection to `file`. The runner answers with the code it was given, so a verb's output shows
// which stored definition ran.
function bootCore(db: DatabaseSync, etagKey = ETAG_KEY, opts: StoreOptions = {}): Core {
  const s = sqliteStore(db, opts);
  return createCore({
    basePath: BASE,
    etagKey,
    objects: s.objects,
    verbs: s.verbs,
    runner: {
      preempts: true,
      invoke: (src: string) =>
        Promise.resolve({ ok: true as const, value: new TextEncoder().encode(src) }),
    },
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: () => Promise.resolve({ principal: ALICE }),
    },
  });
}

const call = (core: Core, method: string, path: string, init: RequestInit = {}) =>
  core.fetch(new Request(`http://localhost${path}`, { method, ...init }), {}, path);

describe("a core over sqliteStore on a file", () => {
  let etag: string | null;

  it("advertises object-data-access, takes a PUT and a deploy, and serves them", async () => {
    const db = new DatabaseSync(file);
    try {
      const core = bootCore(db);
      const doc = (await (await call(core, "GET", `${BASE}/.well-known/restact`)).json()) as {
        service: { features: string[] };
      };
      for (const f of ["object-data-access", "atomic-conditional", "code-management"]) {
        assert.ok(
          doc.service.features.includes(f),
          `advertises ${f}: ${doc.service.features.join()}`,
        );
      }

      const put = await call(core, "PUT", `${BASE}/act/pets/fido`, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Fido" }),
      });
      assert.ok(put.status === 200 || put.status === 201, `PUT ${put.status}`);
      const got = await call(core, "GET", `${BASE}/act/pets/fido`);
      assert.equal(got.status, 200);
      etag = got.headers.get("etag");
      assert.ok(etag, "the object has an ETag");

      // The deploy's anchor object comes first (ADR 0027 strict binding), made by the same caller.
      const anchor = await call(core, "PUT", `${BASE}/act/animals/dogs/fido`, {
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(anchor.status, 201, "creating the anchor object");
      const dep = await call(
        core,
        "POST",
        `${BASE}/act/modules?verb=animals%2Fdogs%2Ffido%3Anoise&kind=action&produces=text%2Fplain`,
        {
          headers: { "content-type": "text/javascript" },
          body: SRC,
        },
      );
      assert.equal(dep.status, 201, await dep.clone().text());
      const ran = await call(core, "POST", `${BASE}/act/animals/dogs/fido:noise`, { body: "x" });
      assert.equal(ran.status, 200);
      assert.equal(await ran.text(), SRC);
    } finally {
      db.close();
    }
  });

  it("a second core on a new connection, with the same etagKey, serves the same object, ETag and verb", async () => {
    assert.ok(etag, "the first test ran");
    const db = new DatabaseSync(file);
    try {
      const core = bootCore(db);
      const got = await call(core, "GET", `${BASE}/act/pets/fido`);
      assert.equal(got.status, 200);
      assert.deepEqual(await got.json(), { name: "Fido" });
      assert.equal(got.headers.get("etag"), etag, "same version, same key, same tag");
      const cond = await call(core, "GET", `${BASE}/act/pets/fido`, {
        headers: { "if-none-match": etag as string },
      });
      assert.equal(cond.status, 304, "the first core's tag still validates");

      const ran = await call(core, "POST", `${BASE}/act/animals/dogs/fido:noise`, { body: "x" });
      assert.equal(ran.status, 200);
      assert.equal(await ran.text(), SRC, "the stored code ran");
    } finally {
      db.close();
    }
  });

  it("a different etagKey changes the tag, so the match above was the key and the stored version", async () => {
    const db = new DatabaseSync(file);
    try {
      const got = await call(bootCore(db, "z".repeat(32)), "GET", `${BASE}/act/pets/fido`);
      assert.equal(got.status, 200);
      assert.notEqual(got.headers.get("etag"), etag);
    } finally {
      db.close();
    }
  });

  it("another namespace in the same file serves neither the object nor the verb", async () => {
    const db = new DatabaseSync(file);
    try {
      const core = bootCore(db, ETAG_KEY, { namespace: "other" });
      assert.equal((await call(core, "GET", `${BASE}/act/pets/fido`)).status, 404);
      assert.equal(
        (await call(core, "POST", `${BASE}/act/animals/dogs/fido:noise`, { body: "x" })).status,
        404,
      );
    } finally {
      db.close();
    }
  });
});

// ADR 0041 section 6: the stored value is the parsed schema, and the same file gives it back after a restart.
describe("verb schemas on a core over sqliteStore", () => {
  const ROUTE = "schemas/cats/tom:meow";
  const IN = JSON.parse(
    '{"properties":{"__proto__":{"type":"string"},"constructor":{"type":"integer"},"é":{"description":"a\\u0000b 😀"}}}',
  );
  const OUT = { type: "array", items: { $ref: "#" } };

  const read = async (core: Core) => {
    const doc = JSON.parse(
      await (await call(core, "GET", `${BASE}/.well-known/restact`)).text(),
    ) as {
      verbs: { route: string; verb?: Record<string, unknown> }[];
    };
    const e = doc.verbs.find((v) => v.route.replace(/^\//, "") === ROUTE);
    assert.ok(e, "the verb is listed");
    const meta = JSON.parse(await (await call(core, "GET", `${BASE}/act/${ROUTE}/meta`)).text());
    return {
      entry: (e.verb ?? e) as Record<string, unknown>,
      meta: (meta.verb ?? meta) as Record<string, unknown>,
    };
  };

  it("takes both schemas in a deploy", async () => {
    const db = new DatabaseSync(file);
    try {
      const core = bootCore(db);
      const anchor = await call(core, "PUT", `${BASE}/act/schemas/cats/tom`, {
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(anchor.status, 201, "creating the anchor object");
      const q = `input_schema=${encodeURIComponent(JSON.stringify(IN))}&output_schema=${encodeURIComponent(JSON.stringify(OUT))}`;
      const dep = await call(
        core,
        "POST",
        `${BASE}/act/modules?verb=${encodeURIComponent(ROUTE)}&kind=action&${q}`,
        { headers: { "content-type": "text/javascript" }, body: SRC },
      );
      assert.equal(dep.status, 201, await dep.clone().text());
      const { entry, meta } = await read(core);
      assert.deepEqual(entry.inputSchema, IN);
      assert.deepEqual(meta.inputSchema, IN);
    } finally {
      db.close();
    }
  });

  it("a new core over the same file reads both back, in discovery and in meta", async () => {
    const db = new DatabaseSync(file);
    try {
      const core = bootCore(db);
      const { entry, meta } = await read(core);
      for (const [where, v] of [
        ["discovery", entry],
        ["meta", meta],
      ] as const) {
        assert.deepEqual(v.inputSchema, IN, `${where} inputSchema`);
        assert.deepEqual(v.outputSchema, OUT, `${where} outputSchema`);
        const props = (v.inputSchema as { properties: object }).properties;
        assert.ok(Object.hasOwn(props, "__proto__"), `${where}: __proto__ is an own member`);
        assert.equal(Object.getPrototypeOf(props), Object.prototype);
      }
    } finally {
      db.close();
    }
  });
});
