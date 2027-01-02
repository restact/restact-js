// The conformance leg on the external executor (ADR 0042, slice X6b). No test starts a proof.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { startPool } from "../../runner/src/node/process/pool.ts";
import { MAX_OUTPUT_BYTES } from "../../runner/src/process/frames.ts";
import { socketParent } from "../../runner/test/external-e2e-helpers.ts";
import { within } from "../../runner/test/external-server-helpers.ts";
import { ensureGen } from "../../runner/test/helpers.ts";
import {
  cannedDeps,
  MIN_MEMORY,
  newRec,
  until,
} from "../../runner/test/process-contract-helpers.ts";
import { LINUX, reapAll } from "../../runner/test/process-proof-helpers.ts";
import { bin as WORKERD } from "../../runner/test/smoke/workerd-serve.ts";
import { fixture } from "../../runner/test/wasm-contract.ts";
import type { PassOptions } from "./conformance/app.ts";
import {
  deployPorts,
  documentDiff,
  PORTS,
  type Server,
  startServer,
  startUnmeteredReference,
} from "./conformance/harness.ts";
import { jsonLines, PINNED, type Run, runOnce, SWAPPED, standIn } from "./conformance-standin.ts";
import { CONTAINED, canned, refusedUpgrade } from "./fixtures/conformance/canned-executor.ts";
import "./fixtures/conformance/use-canned-external.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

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

type Containment = { preset: string; presetVersion: string; reach: string; uncontained: boolean };
type ExternalServer = Omit<Server, "objects"> & {
  pool: { readonly executors: { spare: number } };
  containment: { server: Containment; front: Containment };
  report(): Promise<string[]>;
  // What main.ts reads for its verdict.
  events(): Promise<{ breaches: string[] }>;
};

// The paths are variables so that typecheck passes while a module is missing, and the failure is the row's own.
const load = async (path: string): Promise<Record<string, unknown>> => import(path);

const startExternal = async (options: PassOptions, stop?: AbortSignal): Promise<ExternalServer> => {
  ensureGen();
  const external = await load("./conformance/external.ts");
  const seam = await load("./conformance/executor-server.ts");
  // Before the start: without the swap the leg would run a real memory proof here.
  const stand = await load("./fixtures/conformance/canned-executor.ts");
  assert.equal(seam.startExecutor, stand.startExecutor, "executor-server.ts was not replaced");
  const start = external.startExternalServer as
    | ((o: PassOptions, stop?: AbortSignal) => Promise<ExternalServer>)
    | undefined;
  assert.ok(start, "external.ts exports no startExternalServer");
  // Past the leg's own bounds (20 s to listen, 30 s for /__leg), so that a missing bound fails and cleans up.
  return within("startExternalServer", start(options, stop), 90_000);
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
    canned.poolVersion = undefined;
    canned.serverVersion = undefined;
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

// Even with a canned executor, these groups check Linux processes and listening
// sockets via /proc. The app bundle and document comparisons above are portable.
describe("the conformance app in workerd on an executor server", { skip: LINUX }, () => {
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

        const reference = await startUnmeteredReference(options);
        try {
          const empty = await discovery(front);
          assert.deepEqual(documentDiff(await discovery(reference), empty), []);
          await deploy(reference);
          await deploy(front);
          const full = await discovery(front);
          assert.equal(empty.verbs.length, 0);
          assert.equal(full.verbs.length, PORTS.length);
          assert.deepEqual(documentDiff(await discovery(reference), full), []);
          assert.deepEqual((await front.events()).breaches, []);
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

  test("X6b.28: a stop before startup opens no executor server", async () => {
    await withLeg(async (_watch, keep) => {
      const reason = new Error("stopped before startup");
      await assert.rejects(
        async () => keep(await startExternal({}, AbortSignal.abort(reason))),
        (e) => e === reason,
      );
      assert.equal(canned.started.length, 0);
    });
  });

  test("X6b.28: a stop while workerd starts removes every process and directory", {
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "restact-x6b-start-"));
    const workerd = await load("./fixtures/conformance/switchable-workerd.ts");
    const useBin = workerd.useBin as (path?: string) => void;
    try {
      // The control pipe stays open without a listen event until the harness ends this process.
      const stand = join(root, "workerd");
      const marker = join(root, "cwd");
      writeFileSync(stand, `#!/bin/sh\npwd > ${quote(marker)}\nexec sleep 60\n`);
      chmodSync(stand, 0o700);
      await withLeg(async (watch, keep) => {
        const before = readdirSync(parentOfSockets());
        useBin(stand);
        const stop = new AbortController();
        const poll = setInterval(() => {
          if (!existsSync(marker) || !readFileSync(marker, "utf8").endsWith("\n")) return;
          watch.sample();
          stop.abort();
          clearInterval(poll);
        }, 25);
        try {
          await assert.rejects(async () => keep(await startExternal({}, stop.signal)), {
            name: "AbortError",
          });
        } finally {
          clearInterval(poll);
        }
        assert.ok(!existsSync(readFileSync(marker, "utf8").trim()), "workerd's directory is left");
        await nothingLeft(watch, socketDirOf(before));
      });
    } finally {
      useBin();
      rmSync(root, { recursive: true, force: true });
    }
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

// --- What the server and the front report (X6b.20 to X6b.22) ---

describe("what the external server reports", { skip: LINUX }, () => {
  after(() => canned.end());

  test("X6b.20: a server breach that happens while events() reads the front is in its breaches", {
    timeout: 120_000,
  }, async () => {
    await withLeg(async (_watch, keep) => {
      const front = await startExternal({});
      keep(front);
      const [started] = canned.started;
      assert.ok(started);
      const real = globalThis.fetch;
      let fired = 0;
      // The breach is made while the front's answer is on its way, so the order is certain.
      globalThis.fetch = async (input, init) => {
        const res = await real(input, init);
        if (new URL(String(input)).pathname === "/__leg") {
          await refusedUpgrade(started.socketPath);
          fired++;
        }
        return res;
      };
      let lines: string[];
      try {
        lines = (await within("events()", front.events(), 40_000)).breaches;
      } finally {
        globalThis.fetch = real;
      }
      assert.equal(fired, 1, "events() did not read the front's /__leg");
      assert.ok(
        started.events.some((e) => e.kind === "protocol-breach"),
        "the server made no breach",
      );
      assert.match(lines.join("\n"), /server protocol-breach/);
    });
  });

  test("X6b.21: report() and events() count the events that an event's dropped member stands for", {
    timeout: 120_000,
  }, async () => {
    await withLeg(async (_watch, keep) => {
      const front = await startExternal({});
      keep(front);
      const [started] = canned.started;
      assert.ok(started);
      for (let i = 0; i < 20; i++) await refusedUpgrade(started.socketPath);
      const breaches = () => started.events.filter((e) => e.kind === "protocol-breach");
      const total = () => breaches().reduce((n, e) => n + 1 + e.dropped, 0);
      // The held event goes out when its window of a second ends.
      assert.ok(await until(() => total() === 20, 10_000), `${total()} of 20 breaches came out`);
      const dropped = breaches().filter((e) => e.dropped > 0);
      assert.ok(dropped.length > 0, "the server dropped no event");

      const report = await front.report();
      assert.match(
        report.join("\n"),
        /^server event protocol-breach \S+: 20$/m,
        "report() does not count 20",
      );
      const lines = (await front.events()).breaches.filter((l) =>
        l.includes("server protocol-breach"),
      );
      const text = lines.join("\n");
      // One line for each of the 20, or lines that give the number: the total, or what each event held back.
      const counted =
        lines.length === 20 ||
        /\b20\b/.test(text) ||
        dropped.every((e) => new RegExp(`\\b(${e.dropped}|${e.dropped + 1})\\b`).test(text));
      assert.ok(counted, `the breaches read as ${lines.length}:\n${text}`);
    });
  });

  test("X6b.22: the front's containment is what the driver got over the wire, not the server's own object", {
    timeout: 120_000,
  }, async () => {
    await withLeg(async (_watch, keep) => {
      // New for each run, so that no constant can give it.
      canned.poolVersion = `wire-${Date.now()}`;
      canned.serverVersion = "of-the-server-object";
      const front = await startExternal({});
      keep(front);
      assert.equal(front.containment.server.presetVersion, canned.serverVersion);
      assert.deepEqual(front.containment.front, {
        ...CONTAINED,
        presetVersion: canned.poolVersion,
      });
    });
  });
});

// --- The leg: main.ts --driver external (X6b.09 to X6b.15, X6b.18, X6b.19) ---

// Each run is main.ts as a process of its own, with the canned server preloaded. The second preload ends the process
// before main.ts when the swap did not take, so no run here can start a real proof.
const HOOKS = ["use-canned-external.ts", "check-canned.ts"].map(
  (f) => `${here}fixtures/conformance/${f}`,
);
// The same for the process leg's runs.
const FAKE_HOOKS = ["use-fake-process.ts", "check-fake.ts"].map(
  (f) => `${here}fixtures/conformance/${f}`,
);
const EXTERNAL = ["--driver", "external"];
const RUN_MS = 120_000;
// Past the second in which the leg takes a signal for a repeat of the first.
const REPEAT_MS = 1_200;
const PASS_NAMES = ["core", "http-verbs", "accessors"] as const;

type Note = {
  event: string;
  pass: number;
  kind?: string;
  socketPath?: string;
  dir?: { path: string; mode: number };
  children?: number[];
  names?: string[];
};
type FrontStart = { pid: number; cwd: string; token: string; tenant: string };
type LegRun = {
  status: number | null;
  out: string; // stdout and stderr in the order written
  runs: Run[];
  notes: Note[];
  fronts: FrontStart[]; // one for each workerd
  secrets: string[]; // the token keys, the tenant keys and every bearer token the binary was given
  left: string[]; // what the run did not end or remove
  // What was up when the run's signal was sent, and whether the leg outlived it by 30 s.
  signalled?: { workerds: number; dirs: number; hung: boolean };
  // From the later signal to the leg's end, when one was sent.
  laterMs?: number;
};

type LegSpec = {
  args?: string[];
  passes?: (root: string) => Record<string, unknown>[];
  // The passes that the run is narrowed to, for rows that need no others (canned-passes.ts).
  only?: (typeof PASS_NAMES)[number][];
  tables?: Partial<typeof PINNED>;
  during?: (root: string) => string;
  // The preload and the program; the process leg's comparison run has other ones.
  preload?: string[];
  env?: (root: string) => Record<string, string>;
  // Sent to main.ts alone, by its pid, once the file exists.
  // later: sent once more when the server's close hangs, past the second in which a repeat is ignored.
  signal?: { name: NodeJS.Signals; when: (root: string) => string; later?: boolean };
};

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const runLeg = async (spec: LegSpec = {}): Promise<LegRun> => {
  const root = mkdtempSync(join(tmpdir(), "restact-x6b-leg-"));
  const watch = watchProcesses();
  let notes: Note[] = [];
  // The leg's socket parent is its own, so a directory that no note names shows too. Not under tmpdir(): the server
  // refuses a socket below a directory that others may write to.
  const sockets = mkdtempSync(join(parentOfSockets(), "restact-x6b-run-"));
  try {
    ensureGen();
    mkdirSync(join(root, "tmp"));
    const tokens = join(root, "tokens.jsonl");
    const stand = standIn(root, {
      ...(spec.tables ? { tables: spec.tables } : {}),
      during: `fs.appendFileSync(${JSON.stringify(tokens)}, JSON.stringify(Object.entries(env).filter(([k]) => k.includes("TOKEN")).map(([, v]) => v)) + "\\n");
${spec.during?.(root) ?? ""}`,
    });
    const log = join(root, "canned.jsonl");
    writeFileSync(
      join(root, "scenario.json"),
      JSON.stringify({ log, only: spec.only, passes: spec.passes?.(root) ?? [] }),
    );
    // workerd behind a script that notes what it was started with. It keeps the pid, and its marker is in workerd's log.
    const fronts = join(root, "fronts.jsonl");
    const workerd = join(root, "workerd");
    writeFileSync(
      workerd,
      `#!/bin/sh
printf '{"pid":%s,"cwd":"%s","token":"%s","tenant":"%s"}\\n' "$$" "$PWD" "$RESTACT_TOKEN_KEY" "$RESTACT_TENANT_KEY" >>${quote(fronts)}
echo "restact-x6b-marker-$$" >&2
exec ${quote(WORKERD)} "$@"
`,
    );
    chmodSync(workerd, 0o700);
    const preload = spec.preload ?? HOOKS;
    for (const hook of preload) assert.ok(existsSync(hook), `no preload ${hook}: nothing is run`);
    const env = {
      PATH: process.env.PATH ?? "",
      TMPDIR: join(root, "tmp"),
      XDG_RUNTIME_DIR: sockets,
      ...stand.env,
      ...(spec.env?.(root) ?? {
        CANNED_SCENARIO: join(root, "scenario.json"),
        CANNED_WORKERD: workerd,
      }),
    };
    const out = join(root, "out.log");
    const fd = openSync(out, "w");
    const child = spawn(
      process.execPath,
      [
        ...preload.flatMap((hook) => ["--import", pathToFileURL(hook).href]),
        `${here}conformance/main.ts`,
        ...(spec.args ?? EXTERNAL),
      ],
      // A group of its own, so that the bound ends the binary and workerd too.
      { env, stdio: ["ignore", fd, fd], detached: true },
    );
    closeSync(fd);
    let signalled: LegRun["signalled"];
    let bound: ReturnType<typeof setTimeout> | undefined;
    const at = spec.signal?.when(root);
    let sentAt = 0;
    let laterAt = 0;
    let laterMs: number | undefined;
    const poll = setInterval(() => {
      if (signalled && spec.signal?.later && !laterAt && Date.now() - sentAt > REPEAT_MS) {
        if (!jsonLines<Note>(log).some((n) => n.event === "hung-close")) return;
        laterAt = Date.now();
        child.kill(spec.signal.name);
      }
      if (!at || signalled || !existsSync(at)) return;
      const sent = {
        workerds: jsonLines<FrontStart>(fronts).filter((f) => statOf(f.pid)).length,
        dirs: jsonLines<Note>(log).filter((n) => n.dir && existsSync(n.dir.path)).length,
        hung: false,
      };
      signalled = sent;
      watch.sample();
      sentAt = Date.now();
      child.kill(spec.signal?.name);
      bound = setTimeout(() => {
        sent.hung = true;
        child.kill("SIGKILL");
      }, 30_000);
    }, 20);
    const status = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => process.kill(-(child.pid as number), "SIGKILL"), RUN_MS);
      child.on("error", reject);
      child.on("close", (code) => {
        if (laterAt) laterMs = Date.now() - laterAt;
        clearTimeout(timer);
        resolve(code);
      });
    }).finally(() => {
      clearInterval(poll);
      clearTimeout(bound);
    });
    notes = jsonLines<Note>(log);
    const starts = notes.filter((n) => n.event === "start");
    const started = jsonLines<FrontStart>(fronts);
    const left = await watch.left();
    for (const s of starts) {
      for (const pid of s.children ?? []) if (statOf(pid)) left.push(`child ${pid}`);
      if (s.socketPath && listening(s.socketPath)) left.push(`listener ${s.socketPath}`);
      if (s.dir && existsSync(s.dir.path)) left.push(s.dir.path);
    }
    for (const f of started) {
      if (statOf(f.pid)) left.push(`workerd ${f.pid}`);
      if (existsSync(f.cwd)) left.push(f.cwd);
    }
    for (const d of [join(root, "tmp"), sockets]) {
      left.push(...readdirSync(d).filter((f) => f.startsWith("restact-x6b")));
    }
    return {
      status,
      out: readFileSync(out, "utf8"),
      runs: stand.runs(),
      notes,
      fronts: started,
      secrets: [
        ...started.flatMap((f) => [f.token, f.tenant]),
        ...jsonLines<string[]>(tokens).flat(),
      ],
      left,
      ...(signalled ? { signalled } : {}),
      ...(laterMs === undefined ? {} : { laterMs }),
    };
  } finally {
    watch.stop();
    for (const n of notes) if (n.dir) rmSync(n.dir.path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(sockets, { recursive: true, force: true });
  }
};

const said = (r: LegRun) => `status ${r.status}\n${r.out.slice(-3000)}`;
// The part of the output that belongs to one pass.
const section = (r: LegRun, pass: (typeof PASS_NAMES)[number]) => {
  const part = r.out.split(/^conformance: pass /m).find((p) => p.startsWith(`${pass}\n`));
  assert.ok(part, `no pass ${pass}: ${said(r)}`);
  return part;
};
// The intercept fired, and the run had no other pass.
const assertOnly = (r: LegRun, name: (typeof PASS_NAMES)[number]) => {
  const narrowed = r.notes.filter((n) => n.event === "narrowed").map((n) => n.names);
  assert.deepEqual(narrowed, [[name]], `not narrowed: ${said(r)}`);
  assert.deepEqual(passesOf(r, "start"), [0], said(r));
};
const asExpected = (r: LegRun, pass: string) => r.out.includes(`conformance: ${pass}: as expected`);
const passesOf = (r: LegRun, event: string) =>
  r.notes.filter((n) => n.event === event).map((n) => n.pass);

// The green run's passes also have events that fail nothing, with a count of its own for each pass and side.
const SERVER_HELD = 40;
const FRONT_HELD = 60;
const injected = (kind: string, dropped: number) => [{ kind, classification: "canned", dropped }];

const green = runOnce(() =>
  runLeg({
    passes: () =>
      PASS_NAMES.map((_, nr) => ({
        serverEvents: injected("executor-lost", SERVER_HELD + nr),
        frontEvents: injected("start-failed", FRONT_HELD + nr),
      })),
    tables: {
      core: PINNED.core
        .replace(/(PASS OPT\/COMP-05 .*)\[\d+ ms\]/, "$1[4321 ms]")
        .replace(/(PASS OPT\/COMP-06 .*)\[\d+ ms\]/, "$1[8765 ms]"),
    },
  }),
);

// The pool's passes go wrong in three ways that each give 1: a changed table, the server's breach and the front's event.
const red = runOnce(() =>
  runLeg({
    tables: { core: SWAPPED },
    passes: (root) => [{}, { breach: join(root, "arm") }, { frontSecurity: true }],
    // The stand-in arms the breach and then calls a verb whose child talks to the host.
    during: (root) => `if (name === "http") {
  fs.writeFileSync(${JSON.stringify(join(root, "arm"))}, "");
  await fetch(env.RESTACT_BASE_URL + "/act/conf:run", {
    method: "POST",
    headers: { authorization: "Bearer " + env.RESTACT_CONFORMANCE_TOKEN, "content-type": "text/plain" },
    body: "call conf:other echo x",
    signal: AbortSignal.timeout(20000),
  }).then((r) => r.text()).catch(() => {});
}`,
  }),
);

// workerd is killed during the first pass; the second's front cannot be read a second time; in the third the server
// breaks the protocol after the binary's last call, while a spare is still short.
const lost = runOnce(() =>
  runLeg({
    passes: (root) => [{}, { frontUnreadable: true }, { lateBreach: join(root, "late") }],
    during: (
      root,
    ) => `if (name === "accessors") fs.writeFileSync(${JSON.stringify(join(root, "late"))}, "");
if (name === "core") {
  const last = fs.readFileSync(${JSON.stringify(join(root, "fronts.jsonl"))}, "utf8").trim().split("\\n").pop();
  process.kill(JSON.parse(last).pid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 300));
}`,
  }),
);

// One spare of the first pass does not come back after the binary; nothing else is wrong in the run.
const short = runOnce(() =>
  runLeg({
    only: ["core"],
    passes: (root) => [{ shortSpares: join(root, "short") }],
    during: (root) =>
      `if (name === "core") fs.writeFileSync(${JSON.stringify(join(root, "short"))}, "");`,
  }),
);

// The binary is gone when the pass comes to start it.
const errored = runOnce(() =>
  runLeg({
    only: ["core"],
    passes: () => [{ serverEvents: injected("executor-lost", 0), removeBinary: true }],
  }),
);

// The signal comes while the binary of the first pass runs, when everything of the pass is up, and again as its close
// begins.
const signalled = (name: NodeJS.Signals, later: boolean) =>
  runLeg({
    signal: { name, when: (root) => join(root, "waiting"), later },
    passes: () => [{ repeatOnClose: name, hangClose: later }],
    during: (root) => `if (name === "core") {
  fs.writeFileSync(${JSON.stringify(join(root, "waiting"))}, "");
  await new Promise((r) => setTimeout(r, 60000));
}`,
  });

const assertNoSecret = (r: LegRun) => {
  // Three of each key and each pass's tokens, so that a run that recorded none cannot pass.
  assert.ok(r.fronts.length === 3 && r.secrets.length > 9, `secrets not seen: ${said(r)}`);
  const out = r.out.toLowerCase();
  for (const [i, secret] of r.secrets.entries()) {
    assert.ok(secret.length >= 32, `secret ${i} is only ${secret.length} long`);
    // Also a token's signature alone. The message names no secret.
    const parts = [secret, secret.split(".").at(-1) as string];
    for (const p of parts)
      assert.ok(!out.includes(p.toLowerCase()), `secret ${i} is in the leg's output`);
  }
};

// Not again under Hono 5: the leg's process inherits neither the --import nor RESTACT_TEST_HONO, so a second run of these
// rows runs the same code, and it is most of this file's time.
describe("main.ts --driver external", {
  skip: LINUX || (process.env.RESTACT_TEST_HONO === "hono-5" && "a child process runs on Hono 4"),
}, () => {
  test("X6b.09: --driver external is taken; with --composition, or any other name, it exits 2 and starts nothing", {
    timeout: 300_000,
  }, async () => {
    const taken = await green();
    assert.equal(passesOf(taken, "start").length, 3, `not taken: ${said(taken)}`);
    for (const args of [
      [...EXTERNAL, "--composition", "--runtime", "node"],
      ["--driver", "externa"],
      ["--driver", "External"],
      ["--driver=external"],
      [...EXTERNAL, "--verbose"],
    ]) {
      const r = await runLeg({ args });
      const what = args.join(" ");
      assert.equal(r.status, 2, `${what}: ${said(r)}`);
      assert.deepEqual(
        [r.notes.length, r.fronts.length, r.runs.length],
        [0, 0, 0],
        `${what}: something started: ${said(r)}`,
      );
      assert.deepEqual(r.left, [], what);
    }
  });

  test("X6b.27: without the preload's narrowing main.ts runs all three passes, in order", {
    timeout: 300_000,
  }, async () => {
    const r = await green();
    assert.ok(!r.notes.some((n) => n.event === "narrowed"), `narrowed: ${said(r)}`);
    const headed = [...r.out.matchAll(/^conformance: pass (.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(headed, [...PASS_NAMES], said(r));
    assert.equal(r.runs.length, 3, said(r));
  });

  test("X6b.10: the process leg's three passes, each with a workerd, a socket and a token key of its own", {
    timeout: 300_000,
  }, async () => {
    const r = await green();
    assert.equal(r.status, 0, said(r));
    for (const pass of PASS_NAMES) assert.ok(asExpected(r, pass), `${pass}: ${said(r)}`);
    assert.equal(r.runs.length, 3);

    // What the process leg asks of the binary, from that leg itself.
    const pool = await runLeg({
      args: ["--driver", "process"],
      preload: FAKE_HOOKS,
      env: (root) => {
        const s = join(root, "pool-scenario.json");
        writeFileSync(s, JSON.stringify({ log: join(root, "pool.jsonl") }));
        return { FAKE_PROCESS_SCENARIO: s };
      },
    });
    assert.equal(pool.status, 0, said(pool));
    const asked = (runs: Run[]) => runs.map(({ args, only, require }) => ({ args, only, require }));
    assert.deepEqual(asked(r.runs), asked(pool.runs));

    const starts = r.notes.filter((n) => n.event === "start");
    assert.equal(starts.length, 3);
    assert.equal(r.fronts.length, 3);
    const distinct = (values: unknown[]) => new Set(values).size;
    assert.equal(distinct(r.fronts.map((f) => f.pid)), 3, "a workerd served two passes");
    assert.equal(distinct(starts.map((s) => s.socketPath)), 3, "a socket served two passes");
    assert.equal(distinct(r.fronts.map((f) => f.token)), 3, "a token key served two passes");
    for (const s of starts) assert.equal(s.dir?.mode, 0o700);
    assert.deepEqual(r.left, []);

    for (const pass of PASS_NAMES) {
      const part = section(r, pass);
      // Both reports, with bubblewrap's version.
      assert.ok((part.match(/bubblewrap/g)?.length ?? 0) >= 2, `${pass}: not two reports\n${part}`);
      assert.match(part, /canned/, `${pass}: no version of bubblewrap`);
    }
    // The depth-8 and fan checks' times outside the table, as the process leg prints them.
    assert.match(section(r, "core"), /^(?! +PASS ).*COMP-05.*4321/m);
    assert.match(section(r, "core"), /^(?! +PASS ).*COMP-06.*8765/m);
  });

  test("X6b.11: a report that is not bubblewrap with a reach test, on either side, ends with 2 before the binary", {
    timeout: 300_000,
  }, async () => {
    // One case for each pass. A case of one side leaves the other's report good, so that each check is needed.
    const cases: Record<string, unknown>[][] = [
      [{ server: { preset: "uid" } }, { server: { reach: "skip" } }, { front: { preset: "uid" } }],
      [{ front: "absent" }, { server: { uncontained: true } }, { front: { reach: "skip" } }],
    ];
    for (const passes of cases) {
      const r = await runLeg({ passes: () => passes });
      const what = JSON.stringify(passes);
      assert.equal(passesOf(r, "start").length, 3, `${what}: ${said(r)}`);
      // A changed report is noted at each read of it, so each pass once.
      const altered = new Set(
        r.notes.filter((n) => n.event.endsWith("-altered")).map((n) => n.pass),
      );
      assert.deepEqual([...altered], [0, 1, 2], `${what}: a report was not changed`);
      assert.equal(r.status, 2, `${what}: ${said(r)}`);
      assert.deepEqual(r.runs, [], `${what}: the binary ran`);
      for (const pass of PASS_NAMES) assert.match(section(r, pass), /bubblewrap|contain/i, what);
      assert.deepEqual(r.left, [], what);
    }
  });

  test("X6b.12: a PASS and a SKIP that change places give 1 and both ids", {
    timeout: 300_000,
  }, async () => {
    const r = await red();
    assert.equal(r.status, 1, said(r));
    const part = section(r, "core");
    assert.match(part, /REC\/IDEM-01 is SKIP, pinned as PASS/);
    assert.match(part, /IDENT\/INVOKER is PASS, pinned as SKIP/);
    assert.equal(r.runs.length, 3, "a red pass stops no other");
    assert.deepEqual(r.left, []);
  });

  test("X6b.13: the chain's and the fan's walls are 2,000 ms plus 9 and 18 times the printed start, at most 30,000", {
    timeout: 300_000,
  }, async () => {
    const r = await green();
    assert.equal(r.runs.length, 3, said(r));
    for (const [i, pass] of PASS_NAMES.entries()) {
      const start = Number(/one start took (\d+) ms/.exec(section(r, pass))?.[1]);
      assert.ok(start > 0, `${pass}: no start was printed`);
      const wall = (starts: number) => Math.min(2_000 + starts * start, 30_000) / 1000;
      assert.deepEqual(r.runs[i]?.walls, Array(9).fill(wall(9)), `${pass}: the chain`);
      assert.equal(r.runs[i]?.fan, wall(18), `${pass}: conf:fan`);
    }
  });

  test("X6b.14: a protocol breach, or an event marked security, gives 1 although every cell is as pinned", {
    timeout: 300_000,
  }, async () => {
    const r = await red();
    assert.ok(
      r.notes.some(
        (n) => n.event === "server-event" && n.pass === 1 && n.kind === "protocol-breach",
      ),
      `no child broke the protocol: ${said(r)}`,
    );
    assert.deepEqual(passesOf(r, "front-security").slice(0, 1), [2], "no event was added");
    assert.equal(r.status, 1, said(r));
    for (const [pass, event] of [
      ["http-verbs", /server\b.*protocol-breach/],
      ["accessors", /front\b.*canned-security/],
    ] as const) {
      const part = section(r, pass);
      assert.ok(!asExpected(r, pass), `${pass} passed: ${part}`);
      assert.match(part, event, `${pass}: the side and the kind are not named`);
      assert.match(part, new RegExp(`conformance: ${pass}: \\d+ problem`));
      // The table was the pinned one, so no cell is a problem.
      assert.doesNotMatch(part, /, pinned as /);
    }
    assert.deepEqual(r.left, []);
  });

  test("X6b.14: a breach that comes before all spare children are back counts", {
    timeout: 300_000,
  }, async () => {
    const r = await lost();
    // A leg that reads the breaches without waiting for the spares never gets this far.
    assert.deepEqual(passesOf(r, "late-breach"), [2], `the leg did not wait: ${said(r)}`);
    const part = section(r, "accessors");
    assert.ok(!asExpected(r, "accessors"), part);
    assert.match(part, /server protocol-breach/);
    assert.doesNotMatch(part, /, pinned as /);
  });

  test("X6b.15: when workerd dies during a pass, the leg does not pass and shows its exit and the end of its log", {
    timeout: 300_000,
  }, async () => {
    const r = await lost();
    assert.equal(r.runs.length, 3, said(r));
    assert.equal(r.status, 1, said(r));
    const part = section(r, "core");
    assert.ok(!asExpected(r, "core"), part);
    assert.match(part, /workerd\b.*SIGKILL/);
    assert.ok(
      part.includes(`restact-x6b-marker-${r.fronts[0]?.pid}`),
      `no end of its log: ${part}`,
    );
    assert.deepEqual(r.left, []);
  });

  test("X6b.18: a run whose front events cannot be read is not a pass", {
    timeout: 300_000,
  }, async () => {
    const r = await lost();
    assert.ok(passesOf(r, "unreadable").includes(1), `/__leg was not read again: ${said(r)}`);
    assert.equal(r.status, 1, said(r));
    const part = section(r, "http-verbs");
    assert.ok(!asExpected(r, "http-verbs"), part);
    assert.match(part, /events could not be read/);
  });

  test("X6b.19: no token key, tenant key or bearer token is in the output, of a green run or a failing one", {
    timeout: 300_000,
  }, async () => {
    for (const run of [green, red, lost]) {
      const r = await run();
      assertNoSecret(r);
    }
  });

  test("X6b.23: a pass that is as expected still names each other event's side, kind and count, once", {
    timeout: 300_000,
  }, async () => {
    const r = await green();
    for (const event of ["server-injected", "front-injected"]) {
      assert.deepEqual([...new Set(passesOf(r, event))], [0, 1, 2], `${event}: ${said(r)}`);
    }
    assert.equal(r.status, 0, said(r));
    for (const [nr, pass] of PASS_NAMES.entries()) {
      assert.ok(asExpected(r, pass), `${pass}: ${said(r)}`);
      const part = section(r, pass);
      for (const [side, kind, count] of [
        ["server", "executor-lost", SERVER_HELD + nr + 1],
        ["front", "start-failed", FRONT_HELD + nr + 1],
      ] as const) {
        const lines = part.split("\n").filter((l) => l.includes(side) && l.includes(kind));
        assert.equal(lines.length, 1, `${pass}: not one line for the ${side}'s ${kind}:\n${part}`);
        assert.match(
          lines[0] as string,
          new RegExp(`\\b${count}\\b`),
          `${pass}: the ${side}'s count`,
        );
      }
    }
  });

  test("X6b.24: a spare that does not come back after the binary gives 1 and the count", {
    timeout: 300_000,
  }, async () => {
    const r = await short();
    assertOnly(r, "core");
    for (const event of ["short", "clock-jumped"]) {
      assert.deepEqual(passesOf(r, event), [0], `${event}: ${said(r)}`);
    }
    assert.equal(r.status, 1, said(r));
    const part = section(r, "core");
    assert.match(part, /\b7 of 8 spare children\b/);
    assert.match(part, /conformance: core: 1 problem/);
    assert.equal(r.runs.length, 1);
    assert.deepEqual(r.left, []);
  });

  test("X6b.25: a pass that an error ends with 2 still prints what the server and the front report", {
    timeout: 300_000,
  }, async () => {
    const r = await errored();
    assertOnly(r, "core");
    assert.deepEqual(passesOf(r, "binary-removed"), [0], said(r));
    assert.equal(r.status, 2, said(r));
    assert.equal(r.runs.length, 0, "the binary ran");
    const part = section(r, "core");
    assert.match(part, /ENOENT/, "not ended by the error");
    assert.match(part, /what the server and the front report/);
    assert.match(part, /server event executor-lost \S+: 1$/m);
    assert.match(part, /server connections: open \d+, refused \d+/);
    assert.match(part, /workerd: running/);
    assert.deepEqual(r.left, []);
  });

  // A supervisor can send one stop twice, so a repeat changes nothing. SIGINT's run has a close that never returns, and a
  // later signal ends that; the socket directory, removed after the server's close, is then all that can stay.
  for (const [name, later] of [
    ["SIGTERM", false],
    ["SIGINT", true],
  ] as const) {
    test(`X6b.26 (${name}): a signal to the leg alone, sent twice, ends all that its pass started${later ? "; a later one ends a hanging close" : ""}`, {
      timeout: 300_000,
    }, async () => {
      const r = await signalled(name, later);
      assert.deepEqual(
        r.signalled,
        { workerds: 1, dirs: 1, hung: false },
        `no signal while the pass was up, or the leg outlived it: ${said(r)}`,
      );
      assert.deepEqual(passesOf(r, "repeat"), [0], `no close began: ${said(r)}`);
      const [dir] = r.notes.flatMap((n) => (n.event === "start" && n.dir ? [n.dir.path] : []));
      assert.ok(dir, said(r));
      assert.deepEqual(r.left, later ? [dir, basename(dir)] : [], `left after ${name}`);
      if (later) {
        assert.ok(r.laterMs !== undefined, `the leg ended at the repeat: ${said(r)}`);
        assert.ok(r.laterMs < 5_000, `the later signal did not end the leg: ${r.laterMs} ms`);
      }
      assert.equal(r.status, name === "SIGINT" ? 130 : 143, said(r));
      assert.match(r.out, new RegExp(`\\b${name}\\b`), "the output does not name the signal");
      assert.equal(passesOf(r, "start").length, 1, "another pass was started after the signal");
    });
  }
});
