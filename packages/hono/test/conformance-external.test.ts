// The conformance leg on the external executor (ADR 0042, slice X6b). No gate: none of these starts a proof.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { build } from "esbuild";
import { startPool } from "../../runner/src/node/process/pool.ts";
import { MAX_OUTPUT_BYTES } from "../../runner/src/process/frames.ts";
import { socketParent } from "../../runner/test/external-e2e-helpers.ts";
import { within } from "../../runner/test/external-server-helpers.ts";
import { ensureGen } from "../../runner/test/helpers.ts";
import { cannedDeps, MIN_MEMORY, newRec } from "../../runner/test/process-contract-helpers.ts";
import { reapAll } from "../../runner/test/process-proof-helpers.ts";
import { bin as WORKERD } from "../../runner/test/smoke/workerd-serve.ts";
import { fixture } from "../../runner/test/wasm-contract.ts";
import type { PassOptions } from "./conformance/app.ts";
import {
  deployPorts,
  documentDiff,
  PORTS,
  type Server,
  startServer,
} from "./conformance/harness.ts";
import { CONTAINED, canned } from "./fixtures/conformance/canned-executor.ts";
import "./fixtures/conformance/use-canned-external.ts";

const here = new URL(".", import.meta.url).pathname;

describe("one app and one comparison for every leg", () => {
  test("X6b.01: app.ts bundles with no node: import and is the only place that creates a core", async () => {
    // Neutral and without shims, as the Worker is built: any node: import on the way fails the build.
    const bundle = await build({
      entryPoints: [`${here}conformance/app.ts`],
      bundle: true,
      platform: "neutral",
      format: "esm",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const output = Object.values(bundle.metafile.outputs)[0];
    assert.ok(output, "the build gave no output");
    assert.ok(output.exports.includes("conformanceApp"), "app.ts exports no conformanceApp");
    assert.deepEqual(
      output.imports.map((i) => i.path),
      [],
      "the bundle leaves imports to the host",
    );
    const creators = ["conformance", "fixtures/conformance"].flatMap((dir) =>
      readdirSync(`${here}${dir}`)
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `${dir}/${f}`)
        .filter((f) => readFileSync(`${here}${f}`, "utf8").includes("createCore(")),
    );
    assert.deepEqual(creators, ["conformance/app.ts"]);
  });

  test("X6b.02: documentDiff names each difference by its path and both values", async () => {
    // Dynamic, so that a missing export is this row's failure and not the whole file's.
    const harness = (await import("./conformance/harness.ts")) as unknown as {
      documentDiff?: (reference: unknown, contained: unknown) => string[];
    };
    const documentDiff = harness.documentDiff;
    assert.ok(documentDiff, "harness.ts exports no documentDiff");

    const verb = (name: string, seconds: unknown) => ({
      verb: { name, capabilities: { maxDurationSeconds: seconds } },
    });
    const doc = () => ({
      service: { features: ["a", "b"] as unknown },
      verbs: [verb("c0", 2), verb("c1", 2)],
    });
    type Doc = ReturnType<typeof doc>;
    const changed = (change: (d: Doc) => void) => {
      const d = doc();
      change(d);
      return documentDiff(doc(), d);
    };
    const one = (lines: string[], path: string, ...values: string[]) => {
      assert.equal(lines.length, 1, lines.join("\n"));
      const [line = ""] = lines;
      assert.ok(line.startsWith(`${path}: `), line);
      for (const v of values) assert.ok(line.slice(path.length).includes(v), line);
    };
    const WALL = "verbs[1].verb.capabilities.maxDurationSeconds";

    assert.deepEqual(documentDiff(doc(), doc()), []);
    // Members are matched by name, so their order says nothing.
    assert.deepEqual(
      documentDiff({ x: 1, y: [{ p: 1, q: 2 }] }, { y: [{ q: 2, p: 1 }], x: 1 }),
      [],
    );

    // A changed limit: the reference's value first.
    assert.deepEqual(
      changed((d) => {
        d.verbs[1] = verb("c1", 7.49);
      }),
      [`${WALL}: 2, 7.49`],
    );
    // A missing verb.
    one(
      changed((d) => {
        d.verbs.pop();
      }),
      "verbs[1]",
      "c1",
    );
    // An added member, on either side.
    const more = { ...doc(), extra: "added" };
    one(documentDiff(doc(), more), "extra", "added");
    one(documentDiff(more, doc()), "extra", "added");
    // A shorter list.
    one(
      changed((d) => {
        d.service.features = ["a"];
      }),
      "service.features[1]",
      "b",
    );
    // A changed order: lists are matched by position, so a swap is one line for each of the two positions.
    const swapped = changed((d) => {
      d.service.features = ["b", "a"];
    });
    assert.equal(swapped.length, 2, swapped.join("\n"));
    one(swapped.slice(0, 1), "service.features[0]", "a", "b");
    one(swapped.slice(1), "service.features[1]", "b", "a");
    // A changed type, also where both sides have the same keys or print the same.
    one(
      changed((d) => {
        d.verbs[1] = verb("c1", "2");
      }),
      WALL,
      "2",
    );
    one(
      changed((d) => {
        d.service.features = { 0: "a", 1: "b" };
      }),
      "service.features",
    );
    one(
      changed((d) => {
        d.verbs[1] = verb("c1", null);
      }),
      WALL,
      "2",
      "null",
    );
  });
});

// --- The Worker and the server beside it (X6b.05 to X6b.08) ---

type Containment = { preset: string; reach: string; uncontained: boolean };
type ExternalServer = Omit<Server, "objects"> & {
  pool: { readonly executors: { spare: number } };
  containment: { server: Containment; front: Containment };
  report(): Promise<string[]>;
  breaches(): Promise<string[]>;
};

// The paths are variables so that typecheck passes while a module is missing, and the failure is the row's own.
const load = async (path: string): Promise<Record<string, unknown>> => import(path);

const startExternal = async (options: PassOptions): Promise<ExternalServer> => {
  ensureGen();
  const external = await load("./conformance/external.ts");
  const seam = await load("./conformance/executor-server.ts");
  // Before the start: without the swap the leg would run a real memory proof here.
  const stand = await load("./fixtures/conformance/canned-executor.ts");
  assert.equal(seam.startExecutor, stand.startExecutor, "executor-server.ts was not replaced");
  const start = external.startExternalServer as
    | ((o: PassOptions) => Promise<ExternalServer>)
    | undefined;
  assert.ok(start, "external.ts exports no startExternalServer");
  // Past the leg's own bounds (20 s to listen, 30 s for /__leg), so that a missing bound fails and cleans up.
  return within("startExternalServer", start(options), 90_000);
};

// A process is its id and its start time: an id alone can be given out again.
type Proc = { pid: number; start: string; argv0: string; cwd: string | undefined };
const statOf = (pid: number): { state: string; ppid: number; start: string } | undefined => {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { state: f[0] as string, ppid: Number(f[1]), start: f[19] as string };
  } catch {
    return undefined;
  }
};
const alive = (p: Proc) => statOf(p.pid)?.start === p.start;

// Every process below this one while it samples, but esbuild's service, which outlives a build by design.
const watchProcesses = () => {
  const seen = new Map<string, Proc>();
  const sample = () => {
    const stats = new Map<number, NonNullable<ReturnType<typeof statOf>>>();
    for (const name of readdirSync("/proc")) {
      const s = /^\d+$/.test(name) ? statOf(Number(name)) : undefined;
      if (s) stats.set(Number(name), s);
    }
    for (const [pid, s] of stats) {
      let up = s.ppid;
      while (up > 1 && up !== process.pid) up = stats.get(up)?.ppid ?? 0;
      if (up !== process.pid) continue;
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        // Empty between fork and exec, and for a zombie: a later sample reads it.
        if (!argv[0] || argv.some((a) => a.startsWith("--service="))) continue;
        let cwd: string | undefined;
        try {
          cwd = readlinkSync(`/proc/${pid}/cwd`);
        } catch {
          // ended between the two reads
        }
        seen.set(`${pid}:${s.start}`, { pid, start: s.start, argv0: argv[0], cwd });
      } catch {
        // ended while it was read
      }
    }
  };
  const timer = setInterval(sample, 15);
  return {
    sample,
    all: () => [...seen.values()],
    workerds: () => [...seen.values()].filter((p) => p.argv0 === WORKERD),
    // What is still there after a moment for the last exits to be collected.
    async left(): Promise<string[]> {
      const end = Date.now() + 5_000;
      while (Date.now() < end && [...seen.values()].some(alive)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      return [...seen.values()].filter(alive).map((p) => `${p.pid} ${p.argv0}`);
    },
    // Stops only what was seen below this process, so a failed row leaves nothing running.
    stop() {
      clearInterval(timer);
      for (const p of seen.values()) {
        if (alive(p)) process.kill(p.pid, "SIGKILL");
      }
    },
  };
};

const listening = (socketPath: string): boolean =>
  readFileSync("/proc/net/unix", "utf8")
    .split("\n")
    .some((l) => l.endsWith(` ${socketPath}`));

const parentOfSockets = (): string => {
  const parent = socketParent();
  assert.ok("dir" in parent, "skip" in parent ? parent.skip : "");
  return parent.dir;
};

// The row's processes, servers and directories, and their end however the row ends.
const withLeg = async (
  row: (w: ReturnType<typeof watchProcesses>, keep: (s: ExternalServer) => void) => Promise<void>,
): Promise<void> => {
  const watch = watchProcesses();
  const kept: ExternalServer[] = [];
  const dirs: string[] = [];
  try {
    await row(watch, (s) => kept.push(s));
  } finally {
    for (const s of kept) await within("close", s.close(), 20_000).catch(() => {});
    dirs.push(...canned.started.map((s) => s.dir.path));
    await canned.end();
    canned.uncontained = false;
    watch.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
};

// The directory of the start that the canned server saw: new, this uid's alone, under the socket parent.
const socketDirOf = (before: readonly string[]) => {
  assert.equal(canned.started.length, 1, "the leg started no executor server, or more than one");
  const [s] = canned.started;
  assert.ok(s);
  assert.equal(dirname(s.dir.path), parentOfSockets(), "the socket is not under socketParent()");
  assert.equal(s.dir.mode, 0o700);
  assert.ok(!before.includes(basename(s.dir.path)), "the socket directory is not a new one");
  return s;
};

const discovery = async (s: Pick<Server, "baseUrl" | "tokens">) => {
  const res = await fetch(`${s.baseUrl}/.well-known/restact`, {
    headers: { authorization: `Bearer ${s.tokens.RESTACT_CONFORMANCE_TOKEN}` },
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as {
    verbs: { verb: { name: string; capabilities: Record<string, unknown> } }[];
  };
};
const deploy = (s: Pick<Server, "baseUrl" | "tokens">, ports?: typeof PORTS) =>
  within(
    "the deploys",
    deployPorts(
      s.baseUrl,
      s.tokens.RESTACT_CONFORMANCE_TOKEN,
      s.tokens.RESTACT_TOKEN_OPERATOR,
      ports,
    ),
    60_000,
  );

// Everything a start leaves must be gone: every process seen, the listener, the directory and workerd's own.
const nothingLeft = async (
  watch: ReturnType<typeof watchProcesses>,
  started: { socketPath: string; dir: { path: string } },
) => {
  assert.deepEqual(await watch.left(), [], "processes are left");
  assert.ok(!listening(started.socketPath), "the executor server still listens");
  assert.ok(!existsSync(started.dir.path), "the socket directory is left");
  for (const w of watch.workerds()) {
    assert.ok(w.cwd && !existsSync(w.cwd), `workerd's directory is left: ${w.cwd}`);
  }
};

describe("the conformance app in workerd on an executor server", () => {
  after(() => canned.end());

  // The options main.ts gives its three passes.
  const PASSES: [string, PassOptions][] = [
    ["core", {}],
    ["http-verbs", { httpVerbs: {}, webhooks: true }],
    ["accessors", { accessors: { implicitBinding: "allow" } }],
  ];

  for (const [name, options] of PASSES) {
    test(`X6b.05 (${name}): the Worker's document equals the thread pool server's, before and after the ports`, {
      timeout: 180_000,
    }, async () => {
      await withLeg(async (watch, keep) => {
        const before = readdirSync(parentOfSockets());
        const front = await startExternal(options);
        keep(front);
        const started = socketDirOf(before);
        watch.sample();
        assert.equal(watch.workerds().length, 1, "one workerd");

        for (const side of [front.containment.server, front.containment.front]) {
          const { preset, reach, uncontained } = side;
          assert.deepEqual(
            { preset, reach, uncontained },
            { preset: CONTAINED.preset, reach: CONTAINED.reach, uncontained: false },
          );
        }
        assert.equal(typeof front.pool.executors.spare, "number");

        const reference = await startServer(options);
        try {
          const empty = await discovery(front);
          assert.deepEqual(documentDiff(await discovery(reference), empty), []);
          await deploy(reference);
          await deploy(front);
          const full = await discovery(front);
          assert.ok(full.verbs.length > empty.verbs.length, "the ports are not listed");
          assert.deepEqual(documentDiff(await discovery(reference), full), []);
          assert.deepEqual(await front.breaches(), []);
        } finally {
          await reference.close();
        }
        await within("close", front.close(), 20_000);
        await nothingLeft(watch, started);
      });
    });
  }

  test("X6b.06: with a component, the front's document equals a process pool's, with the driver's limits", {
    timeout: 180_000,
  }, async () => {
    await withLeg(async (_watch, keep) => {
      const front = await startExternal({});
      keep(front);
      const rec = newRec();
      let reference: Server | undefined;
      try {
        reference = await startServer({
          makeRunner: () =>
            startPool(
              { uncontained: true, memoryLimitBytes: MIN_MEMORY, size: 2, maxProcesses: 3 },
              { extraReachTargets: [] },
              cannedDeps(rec),
              "plain",
            ),
        });
        const documents = [];
        for (const server of [reference, front]) {
          // One port first, for the object the component's deploy binds to.
          await deploy(
            server,
            PORTS.filter((p) => p.q.startsWith("conf:other&")),
          );
          const res = await fetch(`${server.baseUrl}/act/modules?verb=conf:probe&kind=function`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${server.tokens.RESTACT_CONFORMANCE_TOKEN}`,
              "content-type": "application/wasm",
            },
            body: fixture("probe"),
            signal: AbortSignal.timeout(90_000),
          });
          assert.equal(res.status, 201, await res.text());
          documents.push(await discovery(server));
        }
        const [pooled, fronted] = documents;
        assert.deepEqual(documentDiff(pooled, fronted), []);
        for (const doc of documents) {
          const probe = doc.verbs.find((e) => e.verb.name === "probe");
          assert.equal(probe?.verb.capabilities.maxOutputBytes, MAX_OUTPUT_BYTES);
          assert.equal(typeof probe?.verb.capabilities.maxMemoryBytes, "number");
        }
      } finally {
        await reference?.close();
        await reapAll(rec.spawned);
      }
    });
  });

  test("X6b.07: a server that reports uncontained is refused by the front, and nothing is left", {
    timeout: 120_000,
  }, async () => {
    await withLeg(async (watch, keep) => {
      const before = readdirSync(parentOfSockets());
      canned.uncontained = true;
      await assert.rejects(
        async () => keep(await startExternal({})),
        // The front's refusal, which only a Worker that does not opt out gives.
        /the executor server reports uncontained: true/,
      );
      const started = socketDirOf(before);
      assert.equal(watch.workerds().length, 1, "no workerd was started, so no front refused");
      await nothingLeft(watch, started);
    });
  });

  test("X6b.08: close() ends workerd, the server and its children and removes the directory", {
    timeout: 120_000,
  }, async () => {
    await withLeg(async (watch, keep) => {
      const before = readdirSync(parentOfSockets());
      const front = await startExternal({});
      keep(front);
      const started = socketDirOf(before);
      watch.sample();
      assert.equal(watch.workerds().length, 1, "one workerd");
      assert.ok(started.rec.spawned.length > 0, "the server has no child");
      assert.ok(listening(started.socketPath), "the server does not listen");
      for (const child of started.rec.spawned) {
        assert.ok(
          watch.all().some((p) => p.pid === child.pid),
          `child ${child.pid} was not seen running`,
        );
      }

      await within("close", front.close(), 20_000);
      await nothingLeft(watch, started);
      await assert.rejects(
        fetch(front.baseUrl, { signal: AbortSignal.timeout(5_000) }),
        /fetch failed/,
      );
    });
  });

  test("X6b.08: a start whose workerd ends at once leaves no server, child, socket or directory", {
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "restact-x6b-workerd-"));
    const workerd = await load("./fixtures/conformance/switchable-workerd.ts");
    const useBin = workerd.useBin as (path?: string) => void;
    try {
      const ran = join(root, "ran");
      const stand = join(root, "workerd");
      writeFileSync(stand, `#!/bin/sh\n: > '${ran}'\nexit 3\n`);
      chmodSync(stand, 0o700);
      await withLeg(async (watch, keep) => {
        const before = readdirSync(parentOfSockets());
        useBin(stand);
        await assert.rejects(
          async () => keep(await startExternal({})),
          /workerd ended before it listened/,
        );
        assert.ok(existsSync(ran), "the stand-in for workerd was not run");
        const started = socketDirOf(before);
        assert.ok(started.rec.spawned.length > 0, "the server was not up");
        await nothingLeft(watch, started);
        // Also a child too short-lived to be sampled.
        for (const child of started.rec.spawned) {
          assert.equal(statOf(child.pid), undefined, `child ${child.pid} is left`);
        }
      });
    } finally {
      useBin();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
