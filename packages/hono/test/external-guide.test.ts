// The external executor's guide run as written (ADR 0042 X7): each row takes its files from the page. The executor
// server is the canned one, whose containment proof is not real; the guide's executor.ts runs in external-live.test.ts.
// Every process is ended and every directory removed in a finally.
// Run under the safety wrapper: systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { socketParent } from "../../runner/test/external-e2e-helpers.ts";
import { type Server, startServer } from "../../runner/test/external-process-helpers.ts";
import { until, within } from "../../runner/test/external-server-helpers.ts";
import { guideBlock, readGuide } from "../../runner/test/guide-blocks.ts";
import { sqliteStore } from "../../store-sql/src/sqlite.ts";
import {
  bundle,
  client,
  deployAndCall,
  esbuild,
  guideKeys,
  guideProject,
  replaced,
  startWorkerd,
  writeConfig,
  writeSources,
} from "./external-guide-helpers.ts";

const PARENT =
  process.platform === "linux" ? socketParent() : { skip: "the executor server needs linux" };
const SKIP = "skip" in PARENT ? PARENT.skip : false;
const LIMIT = { skip: SKIP, timeout: 90_000 };

type Cleanup = () => unknown;

// A project directory, a 0700 directory for sockets, and a list of cleanups that run in reverse whatever the row does.
async function rig(
  use: (r: { dir: string; sockets: string; later(f: Cleanup): void }) => Promise<void>,
): Promise<void> {
  const cleanups: Cleanup[] = [];
  const later = (f: Cleanup) => void cleanups.push(f);
  // Thrown after the finally, so that a failing row keeps its own error.
  const failed: unknown[] = [];
  try {
    const dir = mkdtempSync(join(tmpdir(), "restact-x7d-"));
    later(() => rmSync(dir, { recursive: true, force: true }));
    const sockets = mkdtempSync(join((PARENT as { dir: string }).dir, "restact-x7d-"));
    later(() => rmSync(sockets, { recursive: true, force: true }));
    chmodSync(sockets, 0o700);
    await use({ dir, sockets, later });
  } finally {
    for (const f of cleanups.reverse()) {
      try {
        await f();
      } catch (e) {
        failed.push(e);
      }
    }
  }
  if (failed.length > 0) throw new AggregateError(failed, "cleanup failed");
}

// The bundled Worker in dir/dist/worker.js.
function built(dir: string): void {
  guideProject(dir);
  writeSources(dir);
  const r = bundle(dir);
  assert.equal(r.status, 0, r.out);
}

async function server(later: (f: Cleanup) => void, socketPath: string): Promise<Server> {
  const s = await startServer(socketPath, "contained");
  later(() => s.end());
  return s;
}

// workerd with the guide's config in a directory of its own beside the bundle.
async function front(
  later: (f: Cleanup) => void,
  dir: string,
  socketPath: string,
  keys: Record<string, string>,
) {
  writeConfig(dir, socketPath);
  const w = await startWorkerd(dir, keys);
  later(() => w.end());
  return w;
}

type Line = {
  kind?: string;
  correlationId?: string | null;
  route?: string;
  depth?: number;
  fix?: string;
};

// The JSON lines of a log, whatever else is in it.
const jsonLines = (log: string): Line[] =>
  log.split("\n").flatMap((l) => {
    const from = l.indexOf("{");
    try {
      return from < 0 ? [] : [JSON.parse(l.slice(from)) as Line];
    } catch {
      return [];
    }
  });

test("X7d.01 the guide's bundle imports only cloudflare:workers", LIMIT, () =>
  rig(async ({ dir }) => {
    built(dir);
    // With every path external, a second pass lists whatever the bundle still imports.
    const left = esbuild(dir, [
      "dist/worker.js",
      "--bundle",
      "--format=esm",
      "--external:*",
      "--metafile=meta.json",
      "--outfile=left.js",
    ]);
    assert.equal(left.status, 0, left.out);
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as {
      outputs: Record<string, { imports: { path: string }[] }>;
    };
    const imports = Object.values(meta.outputs).flatMap((o) => o.imports.map((i) => i.path));
    assert.deepEqual(imports, ["cloudflare:workers"]);

    writeFileSync(join(dir, "app.ts"), `import "node:fs";\n${guideBlock("ts", "// app.ts")}`);
    const refused = bundle(dir);
    assert.notEqual(refused.status, 0, "a node: import was bundled");
    assert.ok(refused.out.includes("node:fs"), refused.out);
  }),
);

test(
  "X7d.02 the guide's config serves the bundle, and a lost server is a 503 with the call in the log",
  LIMIT,
  () =>
    rig(async ({ dir, sockets, later }) => {
      built(dir);
      const socketPath = join(sockets, "executor.sock");
      const s = await server(later, socketPath);
      const keys = guideKeys();
      const w = await front(later, dir, socketPath, keys);
      const c = client(w.url, keys.RESTACT_TOKEN_KEY);
      await deployAndCall(c);
      assert.equal(s.jobs.length > 0, true, "the server ran the call");

      s.proc.kill("SIGKILL");
      await within("the server to end", s.exited);
      const r = await c.call("there");
      assert.equal(r.status, 503, r.body);
      const ofCall = () => jsonLines(w.log()).filter((l) => typeof l.correlationId === "string");
      await until("a log line of the call", () => ofCall().length > 0, 10_000);
      const line = ofCall()[0] as Line;
      assert.deepEqual([line.route, line.depth], ["ada:hi", 0], w.log());
      assert.ok((line.correlationId as string).length > 0, w.log());
    }),
);

test("X7d.03 without the tenant key every request is 503 and only the log names it", LIMIT, () =>
  rig(async ({ dir, sockets, later }) => {
    built(dir);
    const { RESTACT_TENANT_KEY: _, ...keys } = guideKeys();
    const w = await front(later, dir, join(sockets, "executor.sock"), keys);
    const c = client(w.url, keys.RESTACT_TOKEN_KEY);
    for (const send of [c.discovery, c.put, () => c.call("there")]) {
      const r = await send();
      assert.equal(r.status, 503, r.body);
      assert.match(r.headers.get("retry-after") ?? "", /^\d+$/);
      assert.doesNotMatch(r.body, /tenantKey|TENANT/);
    }
    await until("the log to name tenantKey", () => w.log().includes("tenantKey"), 10_000);
  }),
);

test(
  "X7d.04 probe.mjs prints what the server's hello names, and exits 1 without a socket",
  LIMIT,
  () =>
    rig(async ({ dir, sockets, later }) => {
      guideProject(dir);
      writeFileSync(join(dir, "probe.mjs"), guideBlock("js", "// probe.mjs"));
      const socketPath = join(sockets, "executor.sock");
      await server(later, socketPath);
      const probe = (path: string) =>
        spawnSync(process.execPath, ["probe.mjs", path], {
          cwd: dir,
          env: {},
          encoding: "utf8",
          timeout: 20_000,
        });
      const { runnerVersion } = await import("../../runner/gen/version.js");
      const { pin, integrityDigest } = await import("../../runner/gen/integrity.js");

      const r = probe(socketPath);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      // The recovery's SQL takes line 2 as it stands, so nothing may be on it beside the pin.
      assert.deepEqual(r.stdout.split("\n").slice(0, 2), [runnerVersion, pin], r.stdout);
      let from = 0;
      for (const value of [runnerVersion, pin, integrityDigest, "canned"]) {
        const found = r.stdout.indexOf(value, from);
        assert.ok(found >= 0, `"${value}" is missing or out of order:\n${r.stdout}`);
        from = found + value.length;
      }

      const none = probe(join(sockets, "none.sock"));
      assert.equal(none.status, 1, none.stdout + none.stderr);
    }),
);

// Stands between a front and its server. From the server's import of the marked member on, what the front sends waits
// for release(), so the verb waits in that import for as long as the row needs.
function holding(listenAt: string, serverAt: string, marker: string) {
  const open = new Set<Socket>();
  const held: (() => void)[] = [];
  let parked = false;
  let released = false;
  const proxy: NetServer = createServer((down) => {
    const up = connect(serverAt);
    let waiting = false;
    for (const s of [down, up]) {
      open.add(s);
      s.on("error", () => {});
      s.on("close", () => open.delete(s));
    }
    down.on("data", (d) => {
      if (waiting && !released) held.push(() => up.write(d));
      else up.write(d);
    });
    up.on("data", (d) => {
      if (d.includes(marker) && !released) {
        waiting = true;
        parked = true;
      }
      down.write(d);
    });
    down.on("end", () => up.end());
    up.on("end", () => down.end());
  });
  return {
    listen: () =>
      new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(listenAt, resolve);
      }),
    parked: () => parked,
    release() {
      released = true;
      for (const send of held.splice(0)) send();
    },
    end() {
      proxy.close();
      for (const s of open) s.destroy();
    },
  };
}

test("X7d.05 a second server takes over while the first finishes its open call", LIMIT, () =>
  rig(async ({ dir, sockets, later }) => {
    built(dir);
    const first = join(sockets, "executor.sock");
    const next = join(sockets, "executor-next.sock");
    const s = await server(later, first);
    await server(later, next);

    const between = holding(join(sockets, "held.sock"), first, "parkmarker");
    later(() => between.end());
    await between.listen();
    const keys = guideKeys();
    const oldDir = join(dir, "old");
    const newDir = join(dir, "new");
    for (const d of [oldDir, newDir]) mkdirSync(join(d, "dist"), { recursive: true });
    for (const d of [oldDir, newDir]) {
      writeFileSync(join(d, "dist/worker.js"), readFileSync(join(dir, "dist/worker.js")));
    }
    const old = client(
      (await front(later, oldDir, join(sockets, "held.sock"), keys)).url,
      keys.RESTACT_TOKEN_KEY,
      AbortSignal.timeout(60_000),
    );
    // For "x" the verb reads a member of its owner's object, which is the import that waits. Its wall limit is the
    // largest a deploy gets, so that a slow machine does not end the call while the row holds it.
    await deployAndCall(
      old,
      "if (input === 'x') { obj.getAt('/ada', 'parkmarker'); return 'waited ' + input } return 'hi ' + input",
      30_000,
    );
    // The second front starts, deploys and answers once before anything waits: a workerd's start is slow under load.
    const second = client((await front(later, newDir, next, keys)).url, keys.RESTACT_TOKEN_KEY);
    await deployAndCall(second, undefined, 30_000);

    let settled = false;
    const answer = old.call("x").finally(() => {
      settled = true;
    });
    answer.catch(() => {});
    later(() => between.release());
    await until("the call to wait in its import", between.parked, 10_000);

    const during = await second.call("there");
    assert.equal(during.status, 200, during.body);

    s.proc.kill("SIGTERM");
    await within("the first server to close", s.closing, 10_000);
    if (settled) {
      // The status and body tell the verb's own timeout (504) from a call that the SIGTERM ended.
      const early = await answer;
      assert.fail(`the call ended before its import was answered: ${early.status} ${early.body}`);
    }
    between.release();
    const r = await within("the waiting call", answer, 15_000);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.body, "waited x");
    assert.equal(await within("the first server's exit", s.exited, 15_000), 0);
    assert.ok(!existsSync(first), "the first server's socket file is left");
    const after = await second.call("there");
    assert.equal(after.status, 200, after.body);
  }),
);

// The processes below one that run workerd, each by its id and start time, since an id can be given out again.
function workerdsBelow(root: number): [number, string][] {
  const stats = readdirSync("/proc")
    .filter((n) => /^[1-9][0-9]*$/.test(n))
    .flatMap((n) => {
      try {
        const stat = readFileSync(`/proc/${n}/stat`, "latin1");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
        return [{ pid: Number(n), name, parent: Number(fields[1]), start: fields[19] as string }];
      } catch {
        return [];
      }
    });
  const below = (parent: number): typeof stats =>
    stats.filter((p) => p.parent === parent).flatMap((p) => [p, ...below(p.pid)]);
  return below(root)
    .filter((p) => p.name === "workerd")
    .map((p) => [p.pid, p.start]);
}

const startTime = (pid: number): string | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
};

test("X7d.06 dev.ts serves the bundle under miniflare and leaves no workerd", LIMIT, () =>
  rig(async ({ dir, sockets, later }) => {
    built(dir);
    writeFileSync(
      join(dir, "dev.ts"),
      replaced(guideBlock("ts", "// dev.ts, development only"), "port: 8080", "port: 0"),
    );
    const socketPath = join(sockets, "executor.sock");
    await server(later, socketPath);
    const keys = guideKeys();
    // A group of its own, so the cleanup reaches its workerd; a TMPDIR of its own, so miniflare's files go with dir.
    const temp = join(dir, "tmp");
    mkdirSync(temp);
    const dev = spawn(process.execPath, ["dev.ts", socketPath], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", TMPDIR: temp, ...keys },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    dev.stderr.on("data", (d) => {
      stderr += d;
    });
    const exited = new Promise<void>((resolve) => {
      dev.on("close", () => resolve());
    });
    let workerds: [number, string][] = [];
    const left = () => workerds.filter(([pid, start]) => startTime(pid) === start);
    later(async () => {
      try {
        process.kill(-(dev.pid as number), "SIGKILL");
      } catch {
        // the group is gone
      }
      for (const [pid] of left()) process.kill(pid, "SIGKILL");
      await within("dev.ts to close", exited, 5_000);
    });
    const url = await within(
      "dev.ts to print its address",
      new Promise<string>((resolve, reject) => {
        createInterface({ input: dev.stdout }).once("line", resolve);
        exited.then(() => reject(new Error(`dev.ts ended: ${stderr}`)));
      }),
      30_000,
    );
    await deployAndCall(client(url.replace(/\/$/, ""), keys.RESTACT_TOKEN_KEY));
    workerds = workerdsBelow(dev.pid as number);
    assert.ok(workerds.length > 0, "no workerd was found below dev.ts");

    dev.kill("SIGTERM");
    await within("dev.ts to end", exited, 10_000);
    await until("no workerd to be left", () => left().length === 0, 10_000);
  }),
);

test(
  "X7d.07 the guide's statement removes every artifact of its namespace and no other",
  LIMIT,
  async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const { artifacts } = sqliteStore(db);
      const sha = "a".repeat(64);
      const keys = ["pin-old", "pin-current"].map((pin) => `${sha}-${pin}`);
      for (const key of keys) await artifacts.put(key, new Uint8Array([1]));
      // Another deployment's row in the same table, under its own namespace.
      const other = sqliteStore(db, { namespace: "other" }).artifacts;
      await other.put(keys[0] as string, new Uint8Array([2]));
      // The page's count, which the operator reads to see that the step is done.
      const counts = [...readGuide().matchAll(/`(SELECT count\(\*\) [^`]+)`/g)];
      assert.equal(counts.length, 1, "one SELECT count(*) query on the page");
      const query = String(counts[0]?.[1]).replace(/\s+/g, " ");
      const count = () => Object.values(db.prepare(query).get() as Record<string, unknown>)[0];
      assert.equal(count(), 2);
      db.prepare(guideBlock("sql", "-- forget every compiled artifact")).run();
      for (const key of keys) assert.equal(await artifacts.get(key), undefined);
      assert.equal(count(), 0);
      assert.deepEqual(await other.get(keys[0] as string), new Uint8Array([2]));
    } finally {
      db.close();
    }
  },
);
