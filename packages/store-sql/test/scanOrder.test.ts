// The memory store and SQLite list the same keys in the same order, page by page and in either direction.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { memoryStore, type ObjectStore } from "@restact/core";
import { sqliteStore } from "../src/sqlite.ts";
import { obj, prng } from "./helpers.ts";

const CHARS = [
  0x2e, 0x30, 0x61, 0x7f, 0x80, 0xe9, 0x301, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xfffd, 0xffff, 0x10000,
  0x103ff, 0x10400, 0x1f600, 0x10ffff,
].map((c) => String.fromCodePoint(c));

async function pages(s: ObjectStore, limit: number, descending: boolean) {
  const out: string[][] = [];
  for (let after: string | undefined; ; after = out.at(-1)?.at(-1)) {
    const p = await s.scan?.("/k/", after, limit, { descending });
    assert.ok(p);
    out.push(p.items.map((x) => x.path));
    if (!p.more) return out;
    assert.ok(out.length < 1000, "the pages do not end");
  }
}

it("memoryStore and sqliteStore scan in one order", async () => {
  const r = prng(1085);
  const pick = () => CHARS[Math.floor(r() * CHARS.length)] as string;
  const some = (n: number) => Array.from({ length: Math.floor(r() * n) }, pick).join("");
  const keys = new Set(CHARS.flatMap((a) => [`/k/${a}`, `/k/a${a}`, `/k/${a}/b`]));
  for (let i = 0; i < 300; i++) keys.add(`/k/${some(3)}${pick()}${some(4)}`);
  const memory = memoryStore().objects;
  const sql = sqliteStore(new DatabaseSync(":memory:")).objects;
  for (const k of keys) {
    for (const s of [memory, sql]) {
      assert.equal(typeof (await s.putObject?.(k, obj() as never, null)), "string", k);
    }
  }
  for (const descending of [false, true]) {
    for (const limit of [1, 7, 100, 1000]) {
      const want = await pages(sql, limit, descending);
      assert.equal(want.flat().length, keys.size);
      assert.deepEqual(await pages(memory, limit, descending), want, `${descending}, ${limit}`);
    }
  }
});
