// XW: measures the ADR 0042 URL form (a Worker's global fetch to a loopback WebSocket server) under wrangler dev and
// under the Miniflare launcher. Never run by pnpm test. Usage from the repository root:
//   systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 300 \
//     pnpm exec node packages/runner/test/xw/probe.ts
// It prints results.json to stdout and also writes it to $XW_RESULTS when that is set. wrangler and ws are installed
// only in a scratch directory, never in a package.json of this repository.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";

const here = import.meta.dirname;
const repoRoot = join(here, "..", "..", "..", "..");
const WRANGLER = "wrangler@4.173.1";

interface Result {
  id: string;
  ok: boolean;
  observed: unknown;
}
type Call = (route: string, params: Record<string, string>) => Promise<unknown>;
interface Ev {
  ev: string;
  via?: string;
  path?: string;
  headers?: Record<string, string>;
  mode?: string;
  isBinary?: boolean;
  len?: number;
  code?: number;
}

const xdg = process.env.XDG_RUNTIME_DIR;
if (!xdg) {
  console.error(
    "XDG_RUNTIME_DIR is unset: the probe keeps its sockets and scratch files there and refuses to run without it.",
  );
  process.exit(1);
}

const children: ChildProcess[] = [];
function start(
  cmd: string,
  args: string[],
  cwd: string,
  logFile: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const log = createWriteStream(logFile);
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  children.push(child);
  return child;
}
async function stopAll(): Promise<void> {
  await Promise.all(
    children.map(
      (c) =>
        new Promise<void>((resolve) => {
          if (c.exitCode !== null || c.signalCode !== null) return resolve();
          const kill = setTimeout(() => c.kill("SIGKILL"), 5000);
          c.once("exit", () => {
            clearTimeout(kill);
            resolve();
          });
          c.kill("SIGTERM");
        }),
    ),
  );
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (typeof a === "object" && a ? resolve(a.port) : reject(new Error("no port"))));
    });
  });
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const MIB = 1024 * 1024;

async function main(): Promise<Result[]> {
  const scratch = mkdtempSync(join(xdg as string, "xw-"));
  chmodSync(scratch, 0o700);
  try {
    return await run(scratch);
  } finally {
    await stopAll();
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function run(scratch: string): Promise<Result[]> {
  const sock = join(scratch, "ext.sock");
  mkdirSync(join(scratch, "plugin"));
  for (const f of ["worker.ts", "server.ts"]) copyFileSync(join(here, f), join(scratch, f));
  for (const f of ["package.json", "index.mjs"])
    copyFileSync(join(here, "plugin", f), join(scratch, "plugin", f));
  copyFileSync(join(here, "probe-package.json"), join(scratch, "package.json"));
  writeFileSync(
    join(scratch, "wrangler.toml"),
    readFileSync(join(here, "wrangler.toml.template"), "utf8").replace("__SOCKET__", sock),
  );

  // A clean environment: no NODE_PATH, and wrangler's config, logs and state stay in the scratch directory.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CI: "true",
    WRANGLER_SEND_METRICS: "false",
    XDG_CONFIG_HOME: join(scratch, "cfg"),
    WRANGLER_LOG_PATH: join(scratch, "logs"),
  };
  delete env.NODE_PATH;

  const install = spawnSync("pnpm", ["install", "--ignore-workspace"], {
    cwd: scratch,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (install.status !== 0)
    throw new Error(`scratch install failed: ${install.stdout}${install.stderr}`);

  const server = start(
    process.execPath,
    ["server.ts", sock],
    scratch,
    join(scratch, "server.log"),
    env,
  );
  const ports = await new Promise<{ v4: number; v6: number | null; unix: boolean }>(
    (resolve, reject) => {
      let buf = "";
      server.stdout?.on("data", (d: Buffer) => {
        buf += d.toString();
        if (buf.includes("\n")) resolve(JSON.parse(buf.split("\n")[0] as string));
      });
      server.once("exit", () => reject(new Error("the probe server exited")));
      setTimeout(() => reject(new Error("the probe server did not report its ports")), 10_000);
    },
  );
  const ctl = async (path: string): Promise<Ev[]> =>
    (await (await fetch(`http://127.0.0.1:${ports.v4}/__ctl/${path}`)).json()) as Ev[];
  const log = (): Promise<Ev[]> => ctl("log");
  const reset = async (): Promise<void> => void (await ctl("reset"));

  const wport = await freePort();
  const iport = await freePort();
  const wlog = join(scratch, "wrangler.out");
  const wr = start(
    "pnpm",
    [
      "dlx",
      "--package",
      WRANGLER,
      "--package",
      `file:${join(scratch, "plugin")}`,
      "wrangler",
      "dev",
      "--local",
      "--port",
      String(wport),
      "--inspector-port",
      String(iport),
    ],
    scratch,
    wlog,
    env,
  );
  let up = false;
  for (let i = 0; i < 120 && !up && wr.exitCode === null; i++) {
    up = await fetch(`http://127.0.0.1:${wport}/`, { signal: AbortSignal.timeout(2000) }).then(
      () => true,
      () => false,
    );
    if (!up) await sleep(500);
  }
  if (!up)
    throw new Error(
      `wrangler dev did not serve within 60 s: ${(() => {
        const t = readFileSync(wlog, "utf8");
        return t.length > 3000 ? `${t.slice(0, 1500)} [...] ${t.slice(-1500)}` : t;
      })()}`,
    );

  const callWrangler: Call = async (route, params) =>
    (
      await fetch(`http://127.0.0.1:${wport}${route}?${new URLSearchParams(params)}`, {
        signal: AbortSignal.timeout(90_000),
      })
    ).json();

  const url4 = `http://127.0.0.1:${ports.v4}/restact-executor`;
  const url6 = ports.v6 ? `http://[::1]:${ports.v6}/restact-executor` : "";
  const redirectUrl = `http://127.0.0.1:${ports.v4}/redirect`;
  const closedUrl = `http://127.0.0.1:${await freePort()}/restact-executor`;

  const upgrades = (evs: Ev[], via: string, path: string): Ev[] =>
    evs.filter((e) => e.ev === "upgrade" && e.via === via && e.path === path);
  const status = (r: unknown): number | null => (r as { status?: number }).status ?? null;
  const is101 = (r: unknown): boolean =>
    status(r) === 101 && (r as { webSocket?: boolean }).webSocket === true;

  // The measurements the two launchers share: M1, M2, M3, M6 and M8.
  async function common(call: Call): Promise<Record<string, unknown>> {
    await reset();
    const up4 = await call("/up", { url: url4 });
    const hdr4 = upgrades(await log(), "v4", "/restact-executor");
    await reset();
    const up6 = url6 ? await call("/up", { url: url6 }) : { skipped: "no ::1 listener" };
    const hdr6 = upgrades(await log(), "v6", "/restact-executor");
    await reset();
    const redirect = await call("/up", { url: redirectUrl });
    const rlog = await log();
    const closed = await call("/up", { url: closedUrl });
    return {
      up4,
      up6,
      headers4: hdr4.map((e) => e.headers),
      headers6: hdr6.map((e) => e.headers),
      redirect,
      redirectRequests: upgrades(rlog, "v4", "/redirect").length,
      targetRequestsAfterRedirect: upgrades(rlog, "v4", "/restact-executor").length,
      closed,
    };
  }

  const results: Result[] = [];
  const w = await common(callWrangler);
  const w4 = w.up4 as { extensions?: unknown; protocol?: unknown };
  results.push({ id: "M1", ok: is101(w.up4), observed: { target: url4, response: w.up4 } });
  results.push({ id: "M2", ok: is101(w.up6), observed: { target: url6 || null, response: w.up6 } });
  void w4;
  results.push({
    id: "M3",
    ok:
      (w.headers4 as unknown[]).length > 0 && (url6 === "" || (w.headers6 as unknown[]).length > 0),
    observed: { v4: w.headers4, v6: w.headers6 },
  });

  await reset();
  const m4 = await callWrangler("/echo", { url: `${url4}?mode=echo` });
  const m4srv = (await log()).filter((e) => e.ev === "msg");
  const m4ok =
    JSON.stringify(
      (m4 as { received?: { type: string; byteLength: number }[] }).received?.map((r) => [
        r.type,
        r.byteLength,
      ]),
    ) === JSON.stringify([1, 1000, 65536].map((n) => ["[object ArrayBuffer]", n]));
  results.push({
    id: "M4",
    ok: m4ok,
    observed: { worker: m4, serverSaw: m4srv.map((e) => ({ isBinary: e.isBinary, len: e.len })) },
  });

  await reset();
  const m5r = await callWrangler("/recv", { url: `${url4}?mode=recv` });
  await reset();
  const m5s = await callWrangler("/send", { url: `${url4}?mode=send` });
  const m5srv = (await log()).filter(
    (e) => e.ev === "msg" || e.ev === "close" || e.ev === "wserror",
  );
  const rcv = (m5r as { received?: { byteLength: number }[] }).received ?? [];
  const sent = (m5s as { steps?: { size: number; ack?: unknown }[] }).steps ?? [];
  results.push({
    id: "M5",
    ok: rcv[0]?.byteLength === 31 * MIB && sent[0]?.ack === `got ${31 * MIB}`,
    observed: { serverToWorker: m5r, workerToServer: m5s, serverSaw: m5srv },
  });

  const m6 = {
    status: status(w.redirect),
    location: (w.redirect as { location?: unknown }).location,
    redirectRequests: w.redirectRequests,
    targetRequestsAfterRedirect: w.targetRequestsAfterRedirect,
  };
  results.push({
    id: "M6",
    ok: m6.status === 302 && m6.redirectRequests === 1 && m6.targetRequestsAfterRedirect === 0,
    observed: m6,
  });

  await reset();
  const m7 = (await callWrangler("/many", { url: `${url4}?mode=many` })) as {
    concurrent?: { opened: number };
    sequential?: { turns: number };
  };
  results.push({
    id: "M7",
    ok: m7.concurrent?.opened === 32 && m7.sequential?.turns === 300,
    observed: m7,
  });

  const m8 = w.closed as { threw?: string };
  results.push({ id: "M8", ok: typeof m8.threw === "string", observed: w.closed });

  // M9: the same Worker under the Miniflare launcher, resolved from the store-sql devDependency.
  let m9: Result;
  try {
    const { Miniflare } = createRequire(join(repoRoot, "packages", "store-sql", "package.json"))(
      "miniflare",
    ) as {
      Miniflare: new (
        o: object,
      ) => { dispatchFetch(u: string): Promise<Response>; dispose(): Promise<void> };
    };
    const contents = stripTypeScriptTypes(readFileSync(join(scratch, "worker.ts"), "utf8"));
    const mf = new Miniflare({
      modules: [{ type: "ESModule", path: "worker.mjs", contents }],
      // The pinned miniflare 4.20260730.0 bundles a workerd that stops at 2026-08-06.
      compatibilityDate: "2026-07-01",
    });
    try {
      const callMf: Call = async (route, params) =>
        (await mf.dispatchFetch(`http://localhost${route}?${new URLSearchParams(params)}`)).json();
      const m = await common(callMf);
      m9 = {
        id: "M9",
        ok:
          is101(m.up4) &&
          status(m.redirect) === 302 &&
          typeof (m.closed as { threw?: string }).threw === "string" &&
          (m.headers4 as unknown[]).length > 0,
        observed: m,
      };
    } finally {
      await mf.dispose();
    }
  } catch (e) {
    m9 = { id: "M9", ok: false, observed: { error: String(e) } };
  }
  results.push(m9);

  // M10: the plugin binding. The scratch install holds the plugin; wrangler runs from the dlx cache.
  await reset();
  const m10 = await callWrangler("/ext", { url: "http://restact-executor/restact-executor" });
  const seen = upgrades(await log(), "unix", "/restact-executor");
  const out = readFileSync(wlog, "utf8");
  results.push({
    id: "M10",
    ok: is101(m10) || (status(m10) === 101 && (m10 as { reply?: unknown }).reply !== null),
    observed: {
      worker: m10,
      hostSeen: seen.map((e) => e.headers?.host),
      unsafeLine: out
        .split("\n")
        .filter((l) => /unsafe/i.test(l))
        .slice(0, 3),
    },
  });
  return results;
}

let code = 0;
try {
  const results = await main();
  const text = JSON.stringify(results, null, 2);
  console.log(text);
  if (process.env.XW_RESULTS) writeFileSync(process.env.XW_RESULTS, `${text}\n`);
} catch (e) {
  console.error(String(e instanceof Error ? e.stack : e));
  code = 1;
}
process.exit(code);
