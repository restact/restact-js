// Two connections to one file, in two threads: the only run on SQLite where calls really interleave, so the only one
// that can fail if a conditional write is not one atomic statement (ADR 0016 section 8).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { sqliteStore } from "../src/sqlite.ts";
import { N, racer } from "./raceHarness.ts";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "restact-race-"));
});
after(() => rm(dir, { recursive: true, force: true }));

for (const kind of ["objects", "verbs"] as const) {
  describe(`two connections race on one file: ${kind}`, () => {
    it(`each of ${N} creates and ${N} replacements has one winner, whose write is stored`, {
      timeout: 60_000,
    }, async () => {
      const file = join(dir, `${kind}.db`);
      const db = new DatabaseSync(file, { timeout: 5000 });
      db.exec("PRAGMA journal_mode=WAL");
      const store = sqliteStore(db); // installs the schema before either racer opens the file

      const flags = new Int32Array(new SharedArrayBuffer(16));
      const rs: ReturnType<typeof racer>[] = [];
      try {
        // One push each, so a constructor that throws for racer 1 leaves racer 0 tracked for the finally.
        rs.push(racer(file, 0, kind, flags));
        rs.push(racer(file, 1, kind, flags));
        await Promise.all(rs.map((r) => r.next("ready")));
        Atomics.store(flags, 0, 1);
        Atomics.notify(flags, 0);
        const created = (await Promise.all(rs.map((r) => r.next("created")))).map(
          (m) => m.created ?? [],
        );

        const read = (i: number) =>
          kind === "objects"
            ? (store.objects.getObject(`/race/${i}`) as { owner: string; version: string })
            : (store.verbs.get(`/race/${i}`, "v") as { owner: string; version: string });
        const versions: string[] = [];
        for (let i = 0; i < N; i++) {
          const winners = [0, 1].filter((w) => created[w]?.[i] !== false);
          assert.equal(
            winners.length,
            1,
            `path ${i}: one create wins, got ${JSON.stringify(created.map((c) => c[i]))}`,
          );
          const row = read(i);
          assert.equal(row.owner, `w${winners[0]}`, `path ${i}: the stored owner is the winner's`);
          assert.equal(
            row.version,
            created[winners[0] as number]?.[i],
            `path ${i}: the winner's version`,
          );
          versions.push(row.version);
        }

        for (const r of rs) r.port.postMessage({ versions });
        Atomics.store(flags, 1, 1);
        Atomics.notify(flags, 1);
        const replaced = (await Promise.all(rs.map((r) => r.next("replaced")))).map(
          (m) => m.replaced ?? [],
        );
        for (let i = 0; i < N; i++) {
          const winners = [0, 1].filter((w) => replaced[w]?.[i] !== false);
          assert.equal(
            winners.length,
            1,
            `path ${i}: one replacement wins at the version read, got ${JSON.stringify(replaced.map((c) => c[i]))}`,
          );
          const row = read(i);
          assert.equal(
            row.owner,
            `w${winners[0]}r`,
            `path ${i}: the stored owner is the replacement winner's`,
          );
          assert.equal(row.version, replaced[winners[0] as number]?.[i]);
          assert.notEqual(row.version, versions[i], "the replacement moved the version");
        }
        // Evidence of contention: a serial run (one thread ahead of the other all along) would give one worker all.
        const wins = (rounds: (string | false)[][]) =>
          rounds.map((r) => r.filter((v) => v !== false).length);
        for (const [what, rounds] of [
          ["creates", created],
          ["replacements", replaced],
        ] as const) {
          const w = wins(rounds);
          assert.ok(
            w.every((n) => n >= 1),
            `each worker won at least one of the ${what}: ${w}`,
          );
        }
      } finally {
        await Promise.all(rs.map((r) => r.done()));
        db.close();
      }
    });
  });
}
