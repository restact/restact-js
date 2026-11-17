// Two connections to one file, in two threads: the only run on SQLite where calls really interleave, so the only one
// that can fail if a conditional write is not one atomic statement (ADR 0016 section 8).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";
import { sqliteStore } from "../src/sqlite.ts";

const N = 200;
let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "restact-race-"));
});
after(() => rm(dir, { recursive: true, force: true }));

type Msg = { ready?: true; created?: (string | false)[]; replaced?: (string | false)[] };

function racer(file: string, id: number, kind: "objects" | "verbs", flags: Int32Array) {
  const ch = new MessageChannel();
  const worker = new Worker(new URL("./raceWorker.ts", import.meta.url), {
    workerData: { file, id, kind, n: N, flags, port: ch.port2 },
    transferList: [ch.port2],
  });
  const waiters = new Map<keyof Msg, (m: Msg) => void>();
  const seen = new Map<keyof Msg, Msg>();
  const failed = new Promise<never>((_, reject) => {
    worker.on("error", reject);
    worker.on("exit", (c) => c !== 0 && reject(new Error(`worker ${id} exited ${c}`)));
  });
  failed.catch(() => {}); // surfaced through next(); never unhandled
  worker.on("message", (m: Msg) => {
    const k = Object.keys(m)[0] as keyof Msg;
    seen.set(k, m);
    waiters.get(k)?.(m);
  });
  const next = (k: keyof Msg): Promise<Msg> =>
    Promise.race([
      failed,
      new Promise<Msg>((res) => {
        const m = seen.get(k);
        if (m) res(m);
        else waiters.set(k, res);
      }),
    ]);
  return { next, port: ch.port1, done: () => worker.terminate() };
}

for (const kind of ["objects", "verbs"] as const) {
  describe(`two connections race on one file: ${kind}`, () => {
    it(`each of ${N} creates and each of ${N} replacements has exactly one winner, and its write is the stored one`, async () => {
      const file = join(dir, `${kind}.db`);
      const db = new DatabaseSync(file, { timeout: 5000 });
      db.exec("PRAGMA journal_mode=WAL");
      const store = sqliteStore(db); // installs the schema before either racer opens the file

      const flags = new Int32Array(new SharedArrayBuffer(16));
      const rs = [racer(file, 0, kind, flags), racer(file, 1, kind, flags)];
      try {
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
